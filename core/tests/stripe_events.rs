//! Disposable Stripe Test webhook rehearsal. No production route or real customer.
#![cfg(unix)]

#[path = "stripe_events/ledger.rs"]
mod ledger;
use axum::{
    Router,
    body::Bytes,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use ledger::{Current, Ledger, Outcome, Reject};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    sync::{Arc, Mutex},
};

const NOW: u64 = 1_800_000_000;
const BINDINGS: &[(&str, &str, &str)] = &[("studio", "cus_a", "sub_a"), ("shop", "cus_b", "sub_b")];
const PLANS: &[(&str, &str, u64)] = &[
    ("price_a", "Smart", 50_000),
    ("price_b", "Pro", 200_000),
    ("price_c", "Max", 500_000),
];

struct Fixture {
    dir: PathBuf,
    key: hmac::Key,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.dir).unwrap();
    }
}
impl Fixture {
    fn new() -> Self {
        let rng = SystemRandom::new();
        let mut nonce = [0; 16];
        rng.fill(&mut nonce).unwrap();
        let dir =
            std::env::temp_dir().join(format!("stripe-test-{:x}", u128::from_le_bytes(nonce)));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Self {
            dir,
            key: hmac::Key::generate(hmac::HMAC_SHA256, &rng).unwrap(),
        }
    }
    fn ledger(&self) -> Ledger<'_> {
        Ledger {
            dir: &self.dir,
            key: &self.key,
            bindings: BINDINGS,
            plans: PLANS,
        }
    }
    fn sign(&self, raw: &[u8], time: u64) -> String {
        let tag = hmac::sign(&self.key, &[format!("{time}.").as_bytes(), raw].concat());
        let hex = tag
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        format!("t={time},v1={hex}")
    }
}

fn event(id: &str, kind: &str) -> Value {
    let object = if kind.starts_with("invoice.") {
        json!({"object":"invoice","customer":"cus_a","parent":{"subscription_details":{"subscription":"sub_a"}}})
    } else {
        json!({"object":"subscription","customer":"cus_a","id":"sub_a","metadata":{"workspace":"shop"}})
    };
    json!({"object":"event","livemode":false,"id":id,"type":kind,"data":{"object":object}})
}
fn paid() -> Current {
    paid_for("cus_a", "sub_a", "price_a", NOW - 3600, NOW + 3600)
}

fn paid_for(customer: &str, sub: &str, price: &str, start: u64, end: u64) -> Current {
    let amount = PLANS.iter().find(|(id, _, _)| *id == price).unwrap().2;
    let item = format!("si_{sub}");
    let invoice = format!("in_{sub}_{price}_{start}");
    let line = json!({
        "object":"line_item","invoice":invoice,"livemode":false,"currency":"inr",
        "amount":amount,"quantity":1,
        "parent":{"type":"subscription_item_details","subscription_item_details":{
            "subscription":sub,"subscription_item":item,"proration":false}},
        "pricing":{"type":"price_details","price_details":{"price":price}},
        "period":{"start":start,"end":end}
    });
    let payment = json!({
        "object":"invoice_payment","id":format!("inpay_{invoice}"),"invoice":invoice,
        "livemode":false,"currency":"inr","status":"paid","amount_paid":amount,
        "payment":{"type":"payment_intent","payment_intent":{
            "id":format!("pi_{invoice}"),"object":"payment_intent","status":"succeeded",
            "livemode":false,"customer":customer,"currency":"inr","amount_received":amount}}
    });
    let latest_invoice = json!({
        "object":"invoice","id":invoice,"customer":customer,"livemode":false,
        "parent":{"type":"subscription_details","subscription_details":{"subscription":sub}},
        "currency":"inr","status":"paid","billing_reason":"subscription_create",
        "amount_due":amount,"amount_paid":amount,"amount_remaining":0,"total":amount,
        "lines":{"has_more":false,"data":[line]},
        "payments":{"has_more":false,"data":[payment]}
    });
    Current {
        subscription: json!({
            "object":"subscription","id":sub,"customer":customer,"livemode":false,
            "status":"active",
            "items":{"has_more":false,"data":[{
                "id":item,"quantity":1,"current_period_start":start,"current_period_end":end,
                "price":{"id":price,"livemode":false,"currency":"inr","unit_amount":amount,
                    "recurring":{"interval":"month","interval_count":1}}
            }]},
            "latest_invoice":latest_invoice
        }),
        credit_transactions: vec![],
        credit_has_more: false,
    }
}

fn credit_renewal(start: u64, end: u64) -> Current {
    let mut current = paid_for("cus_a", "sub_a", "price_a", start, end);
    let invoice = &mut current.subscription["latest_invoice"];
    invoice["billing_reason"] = json!("subscription_cycle");
    invoice["amount_due"] = json!(0);
    invoice["amount_paid"] = json!(0);
    invoice["payments"]["data"] = json!([]);
    current.credit_transactions.push(json!({
        "object":"customer_balance_transaction","id":"cbtxn_renewal",
        "type":"applied_to_invoice","customer":"cus_a","invoice":invoice["id"],
        "livemode":false,"currency":"inr","amount":50_000
    }));
    current
}

fn deliver(f: &Fixture, id: &str, at: u64, current: Current) {
    let raw = serde_json::to_vec(&event(id, "invoice.paid")).unwrap();
    assert_eq!(
        f.ledger()
            .deliver(&f.sign(&raw, at), &raw, at, |_| Some(current)),
        Ok(Outcome::Applied)
    );
}

#[test]
fn rejects_unsigned_stale_other_merchant_and_cross_workspace_events() {
    let f = Fixture::new();
    let ledger = f.ledger();
    let initial = event("evt_a", "customer.subscription.created");
    let body = initial.to_string();
    let raw = body.as_bytes();
    let valid = f.sign(raw, NOW);
    for bad in [
        "".to_owned(),
        valid.replace("v1=", "v0="),
        f.sign(raw, NOW - 301),
        f.sign(raw, NOW + 301),
        format!("{valid},t={NOW}"),
        f.sign(format!(" {body}").as_bytes(), NOW),
        Fixture::new().sign(raw, NOW),
    ] {
        assert_eq!(
            ledger.deliver(&bad, raw, NOW, |_| panic!()),
            Err(Reject::Signature)
        );
    }
    for (path, value) in [
        ("account", json!("acct_other")),
        ("context", json!("context")),
        ("livemode", json!(true)),
    ] {
        let mut other = initial.clone();
        other[path] = value;
        let raw = serde_json::to_vec(&other).unwrap();
        assert_eq!(
            ledger.deliver(&f.sign(&raw, NOW), &raw, NOW, |_| panic!()),
            Err(Reject::Payload)
        );
    }
    let mut other = initial.clone();
    other["data"]["object"]["customer"] = json!("cus_b");
    let raw2 = serde_json::to_vec(&other).unwrap();
    assert_eq!(
        ledger.deliver(&f.sign(&raw2, NOW), &raw2, NOW, |_| panic!()),
        Err(Reject::Binding)
    );
    let mut wrong = paid();
    wrong.subscription["id"] = json!("sub_b");
    assert_eq!(
        ledger.deliver(&valid, raw, NOW, |_| Some(wrong)),
        Err(Reject::Binding)
    );
    assert!(ledger.read().unwrap().events.is_empty());
    assert_eq!(
        ledger.deliver(&format!("v1=bad,{valid}"), raw, NOW, |_| Some(paid())),
        Ok(Outcome::Applied)
    );
}

#[test]
fn concurrent_delivery_has_one_commit_and_reopens_without_reapplying() {
    let f = Fixture::new();
    let raw = serde_json::to_vec(&event("evt_concurrent", "invoice.paid")).unwrap();
    let sig = f.sign(&raw, NOW);
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..5)
            .map(|_| {
                scope.spawn(|| {
                    f.ledger()
                        .deliver(&sig, &raw, NOW, |_| Some(paid()))
                        .unwrap()
                })
            })
            .collect();
        assert_eq!(
            workers
                .into_iter()
                .map(|w| w.join().unwrap())
                .filter(|o| *o == Outcome::Applied)
                .count(),
            1
        );
    });
    assert_eq!(
        f.ledger().deliver(&sig, &raw, NOW, |_| panic!()),
        Ok(Outcome::Duplicate)
    );
    assert_eq!(f.ledger().read().unwrap().events.len(), 1);
}

#[tokio::test]
async fn loopback_reconciles_current_test_subscription_instead_of_event_order() {
    let f = Arc::new(Fixture::new());
    // A real grant for another workspace must survive every transition.
    let mut shop = event("evt_shop", "customer.subscription.created");
    shop["data"]["object"]["customer"] = json!("cus_b");
    shop["data"]["object"]["id"] = json!("sub_b");
    let raw = serde_json::to_vec(&shop).unwrap();
    let max = paid_for("cus_b", "sub_b", "price_c", NOW - 3600, NOW + 3600);
    f.ledger()
        .deliver(&f.sign(&raw, NOW), &raw, NOW, |_| Some(max))
        .unwrap();
    let current = Arc::new(Mutex::new(None::<Current>));
    let fixture = f.clone();
    let source = current.clone();
    let app = Router::new().route(
        "/events",
        post(move |headers: HeaderMap, body: Bytes| async move {
            let signature = headers
                .get("stripe-signature")
                .and_then(|h| h.to_str().ok())
                .unwrap_or_default();
            match fixture.ledger().deliver(signature, &body, NOW, |id| {
                assert_eq!(id, "sub_a");
                source.lock().unwrap().clone()
            }) {
                Ok(Outcome::Applied) => StatusCode::OK,
                Ok(_) => StatusCode::NO_CONTENT,
                Err(Reject::Retry) => StatusCode::SERVICE_UNAVAILABLE,
                Err(_) => StatusCode::BAD_REQUEST,
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/events", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut pro = paid_for("cus_a", "sub_a", "price_b", NOW - 3600, NOW + 3600);
    pro.subscription["latest_invoice"]["billing_reason"] = json!("subscription_update");
    let mut overdue = pro.clone();
    overdue.subscription["status"] = json!("past_due");
    overdue.subscription["latest_invoice"]["status"] = json!("open");
    let mut canceled = pro.clone();
    canceled.subscription["status"] = json!("canceled");
    let mut unknown = paid();
    unknown.subscription["items"]["data"][0]["price"]["id"] = json!("price_unknown");
    // Keep invoice pricing aligned: deny unknown catalog ID, not a line mismatch.
    unknown.subscription["latest_invoice"]["lines"]["data"][0]["pricing"]["price_details"]["price"] =
        json!("price_unknown");
    // Keep the invoice line and subscription period aligned: expiry alone denies.
    let expired = paid_for("cus_a", "sub_a", "price_a", NOW - 3600, NOW);
    let mut open = paid();
    open.subscription["latest_invoice"]["status"] = json!("open");
    for (id, kind, snapshot, expected, access) in [
        ("evt_start", "invoice.paid", None, 503, None),
        (
            "evt_start",
            "invoice.paid",
            Some(paid()),
            200,
            Some("Smart"),
        ),
        (
            "evt_change",
            "customer.subscription.updated",
            Some(pro.clone()),
            200,
            Some("Pro"),
        ),
        (
            "evt_failure",
            "invoice.payment_failed",
            Some(overdue.clone()),
            200,
            None,
        ),
        ("evt_older", "invoice.paid", Some(overdue), 200, None),
        (
            "evt_recovered",
            "invoice.paid",
            Some(pro.clone()),
            200,
            Some("Pro"),
        ),
        (
            "evt_unknown",
            "customer.subscription.updated",
            Some(unknown),
            200,
            None,
        ),
        ("evt_open", "invoice.payment_failed", Some(open), 200, None),
        (
            "evt_expired",
            "customer.subscription.updated",
            Some(expired),
            200,
            None,
        ),
        ("evt_renew", "invoice.paid", Some(pro), 200, Some("Pro")),
        (
            "evt_cancel",
            "customer.subscription.deleted",
            Some(canceled.clone()),
            200,
            None,
        ),
        (
            "evt_early",
            "customer.subscription.created",
            Some(canceled),
            200,
            None,
        ),
        ("evt_start", "invoice.paid", Some(paid()), 204, None),
        (
            "evt_checkout",
            "checkout.session.completed",
            Some(paid()),
            204,
            None,
        ),
    ] {
        *current.lock().unwrap() = snapshot;
        let body = serde_json::to_vec(&event(id, kind)).unwrap();
        let response = client
            .post(&url)
            .header("Stripe-Signature", f.sign(&body, NOW))
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), expected, "{id}");
        let state = f.ledger().read().unwrap();
        assert_eq!(
            state.access.get("studio").map(String::as_str),
            access,
            "{id}"
        );
        assert_eq!(state.access.get("shop").map(String::as_str), Some("Max"));
    }
    assert_eq!(f.ledger().read().unwrap().events.len(), 12);
    server.abort();
}

#[test]
fn paid_labels_and_mismatched_collection_cannot_grant_a_workspace() {
    let f = Fixture::new();

    // Initial zero-due and manually marked paid subscriptions are not collection.
    let mut zero = credit_renewal(NOW - 3600, NOW + 3600);
    zero.subscription["latest_invoice"]["billing_reason"] = json!("subscription_create");
    zero.credit_transactions.clear();
    deliver(&f, "evt_zero_initial", NOW, zero);
    assert!(!f.ledger().read().unwrap().access.contains_key("studio"));
    deliver(
        &f,
        "evt_credit_without_paid_history",
        NOW,
        credit_renewal(NOW - 3600, NOW + 3600),
    );
    assert!(!f.ledger().read().unwrap().access.contains_key("studio"));

    // Every malformed positive fixture is checked against an existing grant so
    // reconciliation must remove it, not merely fail to create a new grant.
    let mut cases = Vec::new();
    let mut out_of_band = paid();
    out_of_band.subscription["latest_invoice"]["paid_out_of_band"] = json!(true);
    cases.push(("out_of_band", out_of_band));
    let mut manual = paid();
    manual.subscription["latest_invoice"]["payments"]["data"][0]["payment"]["type"] =
        json!("payment_record");
    cases.push(("manual_record", manual));
    let mut empty = paid();
    empty.subscription["latest_invoice"]["payments"]["data"] = json!([]);
    cases.push(("paid_label_only", empty));
    let mut pending = paid();
    pending.subscription["latest_invoice"]["payments"]["data"][0]["payment"]["payment_intent"]["status"] =
        json!("processing");
    cases.push(("processing", pending));
    let mut partial = paid();
    partial.subscription["latest_invoice"]["payments"]["data"][0]["amount_paid"] = json!(1);
    cases.push(("partial_assignment", partial));
    let mut short = paid();
    short.subscription["latest_invoice"]["payments"]["data"][0]["payment"]["payment_intent"]["amount_received"] =
        json!(1);
    cases.push(("partial_intent", short));
    let mut unexpanded = paid();
    unexpanded.subscription["latest_invoice"]["payments"]["data"][0]["payment"]["payment_intent"] =
        json!("pi_unexpanded");
    cases.push(("unexpanded_intent", unexpanded));
    let mut wrong_invoice = paid();
    wrong_invoice.subscription["latest_invoice"]["payments"]["data"][0]["invoice"] =
        json!("in_other");
    cases.push(("foreign_invoice_payment", wrong_invoice));
    let mut wrong_customer = paid();
    wrong_customer.subscription["latest_invoice"]["payments"]["data"][0]["payment"]["payment_intent"]
        ["customer"] = json!("cus_b");
    cases.push(("foreign_customer", wrong_customer));
    let mut wrong_subscription = paid();
    wrong_subscription.subscription["latest_invoice"]["parent"]["subscription_details"]["subscription"] =
        json!("sub_b");
    cases.push(("foreign_subscription", wrong_subscription));
    let mut live = paid();
    live.subscription["latest_invoice"]["payments"]["data"][0]["payment"]["payment_intent"]["livemode"] =
        json!(true);
    cases.push(("live_intent", live));
    let mut usd = paid();
    usd.subscription["latest_invoice"]["currency"] = json!("usd");
    cases.push(("wrong_currency", usd));
    let mut stale_price = paid();
    stale_price.subscription["latest_invoice"]["lines"]["data"][0]["pricing"]["price_details"]["price"] =
        json!("price_c");
    cases.push(("wrong_invoice_price", stale_price));
    let mut stale_period = paid();
    stale_period.subscription["latest_invoice"]["lines"]["data"][0]["period"]["end"] = json!(NOW);
    cases.push(("stale_period", stale_period));
    let mut catalog_mismatch = paid();
    catalog_mismatch.subscription["items"]["data"][0]["price"]["unit_amount"] = json!(1);
    cases.push(("wrong_catalog_amount", catalog_mismatch));
    let mut incomplete = paid();
    incomplete.subscription["latest_invoice"]["payments"]["has_more"] = json!(true);
    cases.push(("incomplete_payments", incomplete));

    for (name, current) in cases {
        deliver(&f, &format!("evt_seed_{name}"), NOW, paid());
        assert_eq!(
            f.ledger()
                .read()
                .unwrap()
                .access
                .get("studio")
                .map(String::as_str),
            Some("Smart"),
            "{name}: genuine collection"
        );
        deliver(&f, &format!("evt_{name}"), NOW, current);
        assert!(
            !f.ledger().read().unwrap().access.contains_key("studio"),
            "{name}: invalid evidence must remove access"
        );
    }
}

#[test]
fn previously_collected_subscription_allows_only_proven_credit_cover_for_renewal() {
    let f = Fixture::new();
    deliver(&f, "evt_genuine_first", NOW, paid());
    deliver(
        &f,
        "evt_same_period",
        NOW,
        credit_renewal(NOW - 3600, NOW + 3600),
    );
    assert!(!f.ledger().read().unwrap().access.contains_key("studio"));
    let later = NOW + 3601;
    let start = NOW + 3600;
    let end = later + 3600;
    let renewal = || credit_renewal(start, end);

    // A previously collected period is necessary but not sufficient.
    for (name, current) in [
        ("incomplete_credit", {
            let mut c = renewal();
            c.credit_has_more = true;
            c
        }),
        ("missing_credit", {
            let mut c = renewal();
            c.credit_transactions.clear();
            c
        }),
        ("other_invoice", {
            let mut c = renewal();
            c.credit_transactions[0]["invoice"] = json!("in_old");
            c
        }),
        ("other_customer", {
            let mut c = renewal();
            c.credit_transactions[0]["customer"] = json!("cus_b");
            c
        }),
        ("wrong_amount", {
            let mut c = renewal();
            c.credit_transactions[0]["amount"] = json!(49_999);
            c
        }),
        ("duplicate_credit", {
            let mut c = renewal();
            // Two identical halves cover the invoice in total; only the duplicate ID denies.
            c.credit_transactions[0]["amount"] = json!(25_000);
            c.credit_transactions.push(c.credit_transactions[0].clone());
            c
        }),
        ("reversed_credit", {
            let mut c = renewal();
            let mut reversal = c.credit_transactions[0].clone();
            reversal["id"] = json!("cbtxn_reversal");
            reversal["type"] = json!("unapplied_from_invoice");
            reversal["amount"] = json!(-50_000);
            c.credit_transactions.push(reversal);
            c
        }),
        ("wrong_reason", {
            let mut c = renewal();
            c.subscription["latest_invoice"]["billing_reason"] = json!("subscription_create");
            c
        }),
        ("out_of_band_credit", {
            let mut c = renewal();
            c.subscription["latest_invoice"]["paid_out_of_band"] = json!(true);
            c
        }),
        ("credit_upgrade", {
            let mut c = paid_for("cus_a", "sub_a", "price_b", start, end);
            let invoice = &mut c.subscription["latest_invoice"];
            invoice["billing_reason"] = json!("subscription_cycle");
            invoice["amount_due"] = json!(0);
            invoice["amount_paid"] = json!(0);
            invoice["payments"]["data"] = json!([]);
            c.credit_transactions.push(json!({
                "object":"customer_balance_transaction","id":"cbtxn_upgrade",
                "type":"applied_to_invoice","customer":"cus_a","invoice":invoice["id"],
                "livemode":false,"currency":"inr","amount":200_000
            }));
            c
        }),
    ] {
        deliver(&f, &format!("evt_invalid_{name}"), later, current);
        assert!(
            !f.ledger().read().unwrap().access.contains_key("studio"),
            "{name}: no credit-only access"
        );
        deliver(&f, &format!("evt_valid_{name}"), later, renewal());
        assert_eq!(
            f.ledger()
                .read()
                .unwrap()
                .access
                .get("studio")
                .map(String::as_str),
            Some("Smart"),
            "{name}: valid renewal remains recoverable"
        );
    }
    // Reopening still finds the valid grant and does not perform another lookup.
    let raw = serde_json::to_vec(&event("evt_valid_credit_upgrade", "invoice.paid")).unwrap();
    assert_eq!(
        f.ledger()
            .deliver(&f.sign(&raw, later), &raw, later, |_| panic!()),
        Ok(Outcome::Duplicate)
    );
}
