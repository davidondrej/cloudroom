//! Test-mode subscription reconciliation, deliberately outside serve-web.
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

#[derive(Debug, PartialEq)]
pub enum Reject {
    Signature,
    Payload,
    Binding,
    Retry,
}

impl From<io::Error> for Reject {
    fn from(_: io::Error) -> Self {
        Self::Retry
    }
}

fn authenticate(key: &hmac::Key, header: &str, body: &[u8], now: u64) -> bool {
    if body.len() > 256 * 1024 || header.len() > 4096 {
        return false;
    }
    let mut parts = header
        .split(',')
        .filter_map(|field| field.trim().strip_prefix("t="));
    let Some(timestamp) = parts.next() else {
        return false;
    };
    if parts.next().is_some()
        || !timestamp.bytes().all(|c| c.is_ascii_digit())
        || !timestamp
            .parse::<u64>()
            .is_ok_and(|time| time.abs_diff(now) <= 300)
    {
        return false;
    }
    let signed = [timestamp.as_bytes(), b".", body].concat();
    header
        .split(',')
        .filter_map(|field| field.trim().strip_prefix("v1="))
        .any(|hex| {
            if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return false;
            }
            let mut bytes = [0; 32];
            for (pos, byte) in bytes.iter_mut().enumerate() {
                let Ok(value) = u8::from_str_radix(&hex[2 * pos..2 * pos + 2], 16) else {
                    return false;
                };
                *byte = value;
            }
            hmac::verify(key, &signed, &bytes).is_ok()
        })
}

#[derive(Default, Deserialize, Serialize)]
pub struct State {
    pub access: BTreeMap<String, String>,
    pub events: BTreeSet<String>,
    #[serde(default)]
    collected: BTreeMap<String, Collection>,
}

#[derive(Deserialize, Serialize)]
struct Collection {
    customer: String,
    subscription: String,
    price: String,
    period_end: u64,
}

/// Synthetic return of a trusted provider lookup, not an event object.
/// The credit transactions must be completely enumerated for the invoice.
#[derive(Clone)]
pub struct Current {
    pub subscription: Value,
    pub credit_transactions: Vec<Value>,
    pub credit_has_more: bool,
}

enum Funding {
    Collected,
    CreditRenewal,
}

fn provider_id(value: &Value, prefix: &str) -> bool {
    value
        .as_str()
        .is_some_and(|id| id.starts_with(prefix) && id.len() > prefix.len())
}

/// This rehearsal accepts one complete, fixed monthly invoice. An eventual
/// production adapter must separately qualify proration, tax, discounts,
/// split and mixed-credit payments before expanding this conservative policy.
fn funded(
    current: &Current,
    customer: &str,
    subscription: &str,
    item: &Value,
    amount: u64,
    prior: Option<&Collection>,
    now: u64,
) -> Option<Funding> {
    let invoice = &current.subscription["latest_invoice"];
    let invoice_id = &invoice["id"];
    let price = &item["price"]["id"];
    let period_start = item["current_period_start"].as_u64()?;
    let period_end = item["current_period_end"].as_u64()?;
    let line = &invoice["lines"]["data"][0];
    let parent = &line["parent"]["subscription_item_details"];
    if current.credit_has_more
        || amount == 0
        || period_start > now
        || now >= period_end
        || !provider_id(&item["id"], "si_")
        || item["price"]["currency"] != "inr"
        || item["price"]["recurring"]["interval"] != "month"
        || item["price"]["recurring"]["interval_count"] != 1
        || item["price"]["unit_amount"].as_u64() != Some(amount)
        || !provider_id(invoice_id, "in_")
        || invoice["object"] != "invoice"
        || invoice["livemode"] != false
        || invoice["customer"] != customer
        || invoice["parent"]["type"] != "subscription_details"
        || invoice["parent"]["subscription_details"]["subscription"] != subscription
        || invoice["currency"] != "inr"
        || invoice["status"] != "paid"
        || (!invoice["paid_out_of_band"].is_null() && invoice["paid_out_of_band"] != false)
        || invoice["amount_remaining"] != 0
        || invoice["total"].as_u64() != Some(amount)
        || invoice["lines"]["has_more"] != false
        || invoice["lines"]["data"]
            .as_array()
            .is_none_or(|lines| lines.len() != 1)
        || line["object"] != "line_item"
        || line["livemode"] != false
        || line["invoice"] != *invoice_id
        || line["currency"] != "inr"
        || line["quantity"] != 1
        || line["amount"].as_u64() != Some(amount)
        || line["pricing"]["type"] != "price_details"
        || line["pricing"]["price_details"]["price"] != *price
        || line["parent"]["type"] != "subscription_item_details"
        || parent["subscription"] != subscription
        || parent["subscription_item"] != item["id"]
        || parent["proration"] != false
        || line["period"]["start"].as_u64() != Some(period_start)
        || line["period"]["end"].as_u64() != Some(period_end)
        || invoice["payments"]["has_more"] != false
    {
        return None;
    }
    let payments = invoice["payments"]["data"].as_array()?;
    let reason = invoice["billing_reason"].as_str()?;
    let due = invoice["amount_due"].as_u64()?;
    let paid = invoice["amount_paid"].as_u64()?;

    // Only Stripe-assigned, collected Test payments count. A manually recorded
    // payment, paid label, unexpanded intent or inconsistent amount is not proof.
    if due == amount
        && paid == due
        && current.credit_transactions.is_empty()
        && matches!(
            reason,
            "subscription_create" | "subscription_cycle" | "subscription_update"
        )
        && let [payment] = payments.as_slice()
    {
        let intent = &payment["payment"]["payment_intent"];
        if payment["object"] == "invoice_payment"
            && provider_id(&payment["id"], "inpay_")
            && payment["invoice"] == *invoice_id
            && payment["livemode"] == false
            && payment["currency"] == "inr"
            && payment["status"] == "paid"
            && payment["amount_paid"].as_u64() == Some(due)
            && payment["payment"]["type"] == "payment_intent"
            && intent["object"] == "payment_intent"
            && provider_id(&intent["id"], "pi_")
            && intent["livemode"] == false
            && intent["customer"] == customer
            && intent["currency"] == "inr"
            && intent["status"] == "succeeded"
            && intent["amount_received"]
                .as_u64()
                .is_some_and(|received| received >= due)
        {
            return Some(Funding::Collected);
        }
        return None;
    }

    // Zero due is not activation. A renewal can keep a previously collected
    // same-price subscription only when the linked net balance debit covers
    // this entire invoice. Stripe's unapplied transaction reverses the debit.
    if due != 0 || paid != 0 || reason != "subscription_cycle" || !payments.is_empty() {
        return None;
    }
    let prior = prior?;
    if prior.customer != customer
        || prior.subscription != subscription
        || price.as_str() != Some(prior.price.as_str())
        || prior.period_end > period_start
    {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut applied = 0_i128;
    for credit in &current.credit_transactions {
        if credit["object"] != "customer_balance_transaction"
            || !provider_id(&credit["id"], "cbtxn_")
            || !ids.insert(credit["id"].as_str()?)
            || credit["customer"] != customer
            || credit["invoice"] != *invoice_id
            || credit["livemode"] != false
            || credit["currency"] != "inr"
        {
            return None;
        }
        let value = credit["amount"].as_i64()?;
        match credit["type"].as_str()? {
            "applied_to_invoice" if value > 0 => applied += i128::from(value),
            "unapplied_from_invoice" if value < 0 => applied += i128::from(value),
            _ => return None,
        }
    }
    (applied == i128::from(amount)).then_some(Funding::CreditRenewal)
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Applied,
    Duplicate,
    Ignored,
}

pub struct Ledger<'a> {
    pub dir: &'a Path,
    pub key: &'a hmac::Key,
    // Pre-provisioned by the server. A webhook never supplies a workspace.
    pub bindings: &'a [(&'a str, &'a str, &'a str)],
    // Trusted Test price ID, plan and monthly INR minor units.
    pub plans: &'a [(&'a str, &'a str, u64)],
}

impl Ledger<'_> {
    pub fn read(&self) -> Result<State, Reject> {
        match File::open(self.dir.join("ledger.json")) {
            Ok(file) => serde_json::from_reader(file).map_err(|_| Reject::Retry),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(State::default()),
            Err(e) => Err(e.into()),
        }
    }

    pub fn deliver(
        &self,
        header: &str,
        raw: &[u8],
        now: u64,
        // Read a fresh Test subscription under the lock, never trust event order.
        current: impl FnOnce(&str) -> Option<Current>,
    ) -> Result<Outcome, Reject> {
        if !authenticate(self.key, header, raw, now) {
            return Err(Reject::Signature);
        }
        let event: Value = serde_json::from_slice(raw).map_err(|_| Reject::Payload)?;
        if event["object"] != "event"
            || event["livemode"] != false
            || !event["account"].is_null()
            || !event["context"].is_null()
        {
            return Err(Reject::Payload);
        }
        let id = event["id"]
            .as_str()
            .filter(|v| v.starts_with("evt_") && v.len() > 4)
            .ok_or(Reject::Payload)?;
        let object = &event["data"]["object"];
        let sub = match event["type"].as_str() {
            Some(
                "customer.subscription.created"
                | "customer.subscription.updated"
                | "customer.subscription.deleted",
            ) if object["object"] == "subscription" => &object["id"],
            Some("invoice.paid" | "invoice.payment_failed") if object["object"] == "invoice" => {
                let parent = &object["parent"]["subscription_details"]["subscription"];
                if parent.is_null() {
                    &object["subscription"]
                } else {
                    parent
                }
            }
            _ => return Ok(Outcome::Ignored),
        };
        let mut matches = self.bindings.iter().filter(|(_, customer, subscription)| {
            object["customer"] == *customer && sub == *subscription
        });
        let &(workspace, customer, subscription) = matches.next().ok_or(Reject::Binding)?;
        if matches.next().is_some()
            || self
                .bindings
                .iter()
                .filter(|(name, _, _)| *name == workspace)
                .count()
                != 1
        {
            return Err(Reject::Binding);
        }

        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(self.dir.join("lock"))?;
        lock.lock()?;
        let mut state = self.read()?;
        if !state.events.insert(id.into()) {
            return Ok(Outcome::Duplicate);
        }
        let current = current(subscription).ok_or(Reject::Retry)?;
        let snapshot = &current.subscription;
        if snapshot["object"] != "subscription"
            || snapshot["livemode"] != false
            || snapshot["id"] != subscription
            || snapshot["customer"] != customer
        {
            return Err(Reject::Binding);
        }
        state.access.remove(workspace);
        let items = &snapshot["items"];
        let item = &items["data"][0];
        // Grant only from a current, single-item subscription with linked funding.
        if snapshot["status"] == "active"
            && snapshot["pause_collection"].is_null()
            && items["has_more"] == false
            && items["data"].as_array().is_some_and(|a| a.len() == 1)
            && item["quantity"] == 1
            && item["price"]["livemode"] == false
            && let Some((price, plan, amount)) = self
                .plans
                .iter()
                .find(|(id, _, _)| item["price"]["id"] == *id)
            && let Some(funding) = funded(
                &current,
                customer,
                subscription,
                item,
                *amount,
                state.collected.get(workspace),
                now,
            )
        {
            if matches!(funding, Funding::Collected) {
                state.collected.insert(
                    workspace.into(),
                    Collection {
                        customer: customer.into(),
                        subscription: subscription.into(),
                        price: (*price).into(),
                        period_end: item["current_period_end"].as_u64().ok_or(Reject::Payload)?,
                    },
                );
            }
            state.access.insert(workspace.into(), (*plan).into());
        }
        let tmp = self.dir.join("pending");
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&serde_json::to_vec(&state).map_err(|_| Reject::Retry)?)?;
        file.sync_all()?;
        fs::rename(tmp, self.dir.join("ledger.json"))?;
        File::open(self.dir)?.sync_all()?;
        Ok(Outcome::Applied)
    }
}
