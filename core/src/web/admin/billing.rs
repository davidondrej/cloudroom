//! Read-only Stripe sandbox checks for the unified Admin window.
use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

const CONFIG: &str = "/run/secrets/bapx-stripe-test.json";
const MAX_BYTES: u64 = 8192;
const COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TestAccount {
    account: String,
    api_key: String,
    smart_price: String,
    pro_price: String,
    max_price: String,
}

impl TestAccount {
    fn prices(&self) -> [(&str, u64); 3] {
        [
            (&self.smart_price, 50_000),
            (&self.pro_price, 200_000),
            (&self.max_price, 500_000),
        ]
    }

    fn valid(&self) -> bool {
        fn id(value: &str, prefix: &str) -> bool {
            value.strip_prefix(prefix).is_some_and(|suffix| {
                (1..=240).contains(&suffix.len())
                    && suffix
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_')
            })
        }
        id(&self.account, "acct_")
            && (id(&self.api_key, "rk_test_") || id(&self.api_key, "sk_test_"))
            && self.prices().iter().all(|(price, _)| id(price, "price_"))
            && self.smart_price != self.pro_price
            && self.smart_price != self.max_price
            && self.pro_price != self.max_price
    }

    async fn retrieve(&self, client: &reqwest::Client, path: &str) -> Option<Value> {
        let response = client
            .get(format!("https://api.stripe.com/v1/{path}"))
            .bearer_auth(&self.api_key)
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        response.json().await.ok()
    }

    async fn verify(&self) -> Option<()> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        let account = self.retrieve(&client, "account").await?;
        if account["object"] != "account" || account["id"] != self.account {
            return None;
        }
        for (id, amount) in self.prices() {
            let price = self.retrieve(&client, &format!("prices/{id}")).await?;
            if !matches_price(&price, id, amount) {
                return None;
            }
        }
        Some(())
    }
}

fn matches_price(price: &Value, id: &str, amount: u64) -> bool {
    price["object"] == "price"
        && price["id"] == id
        && price["active"] == true
        && price["livemode"] == false
        && price["currency"] == "inr"
        && price["unit_amount"].as_u64() == Some(amount)
        && price["billing_scheme"] == "per_unit"
        && price["transform_quantity"].is_null()
        && price["type"] == "recurring"
        && price["recurring"]["interval"] == "month"
        && price["recurring"]["interval_count"] == 1
        && price["recurring"]["usage_type"] == "licensed"
}

#[derive(Default)]
struct Check {
    started: Option<Instant>,
    result: Option<(bool, u64)>,
}

#[derive(Default)]
pub(super) struct Billing {
    account: Option<TestAccount>,
    invalid: bool,
    check: tokio::sync::Mutex<Check>,
}

impl Billing {
    pub(super) fn from_mount(path: &FilePath) -> Self {
        let metadata = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Self::default(),
            result => result.ok(),
        };
        let account = metadata
            .filter(|m| m.is_file() && m.len() <= MAX_BYTES && m.permissions().mode() & 0o177 == 0)
            .and_then(|_| File::open(path).ok())
            .and_then(|file| {
                serde_json::from_reader::<_, TestAccount>(file.take(MAX_BYTES + 1)).ok()
            })
            .filter(TestAccount::valid);
        Self {
            invalid: account.is_none(),
            account,
            check: Default::default(),
        }
    }
    pub(super) fn configured() -> Self {
        Self::from_mount(FilePath::new(CONFIG))
    }
    fn status(&self, check: &Check) -> Json<Value> {
        let status = match (&self.account, check.result) {
            (None, _) if self.invalid => "invalid",
            (None, _) => "missing",
            (_, None) => "unchecked",
            (_, Some((true, _))) => "verified",
            (_, Some((false, _))) => "failed",
        };
        Json(json!({
            "test": status, "lastCheck": check.result.map(|(_, time)| time),
            "live": false, "checkout": false
        }))
    }
}

pub(super) async fn status(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Failure> {
    let billing = &account_operator(&site, &headers)?.billing;
    let check = billing.check.try_lock().map_err(|_| BUSY)?;
    Ok(billing.status(&check))
}

const BUSY: Failure = Failure(
    StatusCode::TOO_MANY_REQUESTS,
    "Wait 30 seconds before checking again.",
);

pub(super) async fn verify(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Failure> {
    let billing = &account_operator(&site, &headers)?.billing;
    mutation(&headers)?;
    let account = billing.account.as_ref().ok_or(Failure(
        StatusCode::CONFLICT,
        "Configure the Stripe test account first.",
    ))?;
    let mut check = billing.check.try_lock().map_err(|_| BUSY)?;
    if check
        .started
        .is_some_and(|start| start.elapsed() < COOLDOWN)
    {
        return Err(BUSY);
    }
    check.started = Some(Instant::now());
    let verified = matches!(
        tokio::time::timeout(Duration::from_secs(12), account.verify()).await,
        Ok(Some(()))
    );
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| UNAVAILABLE)?
        .as_secs();
    check.result = Some((verified, time));
    account_operator(&site, &headers)?;
    Ok(billing.status(&check))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    fn fixture() -> Value {
        json!({
            "account":"acct_fixture", "api_key":format!("rk_{}_fixture", "test"),
            "smart_price":"price_a", "pro_price":"price_b", "max_price":"price_c"
        })
    }

    #[test]
    fn test_mode_rejects_crossed_prices_live_credentials_and_unknown_fields() {
        let parse =
            |input: Value| serde_json::from_value::<TestAccount>(input).is_ok_and(|a| a.valid());
        assert!(parse(fixture()));
        for (field, value) in [
            ("api_key", "rk_live_invalid"),
            ("api_key", "pk_test_invalid"),
            ("account", "wrong"),
            ("max_price", "price_a"),
            ("pro_price", "price_a?x=y"),
            ("smart_price", "price_/fake"),
            ("secret", "unexpected"),
        ] {
            let mut input = fixture();
            input[field] = json!(value);
            assert!(!parse(input));
        }
    }

    #[test]
    fn prices_require_active_licensed_monthly_test_inr() {
        let price = json!({
            "object": "price", "id": "price_a", "active": true, "livemode": false,
            "currency": "inr", "unit_amount": 50_000, "type": "recurring",
            "billing_scheme":"per_unit", "recurring": {
                "usage_type":"licensed", "interval":"month", "interval_count":1
            }
        });
        assert!(matches_price(&price, "price_a", 50_000));
        assert!(!matches_price(&price, "price_b", 50_000));
        assert!(!matches_price(&price, "price_a", 200_000));
        for (path, value) in [
            ("/active", json!(false)),
            ("/livemode", json!(true)),
            ("/currency", json!("usd")),
            ("/recurring/interval", json!("year")),
            ("/recurring/usage_type", json!("metered")),
            ("/recurring/interval_count", json!(2)),
            ("/type", json!("one_time")),
            ("/billing_scheme", json!("tiered")),
        ] {
            let mut invalid = price.clone();
            *invalid.pointer_mut(path).unwrap() = value;
            assert!(!matches_price(&invalid, "price_a", 50_000));
        }
    }

    #[test]
    fn status_never_exposes_configuration_and_rejects_shared_read_access() {
        let path = env::temp_dir().join(format!("bapx-billing-{}", std::process::id()));
        let mut config = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        config.write_all(fixture().to_string().as_bytes()).unwrap();
        let settings = Billing::from_mount(&path);
        config
            .set_permissions(std::fs::Permissions::from_mode(0o644))
            .unwrap();
        let insecure = Billing::from_mount(&path);
        std::fs::remove_file(&path).unwrap();
        assert_eq!(
            settings.status(&Check::default()).0,
            json!({"test":"unchecked","lastCheck":null,"live":false,"checkout":false})
        );
        assert_eq!(insecure.status(&Check::default()).0["test"], "invalid");
        assert_eq!(
            Billing::from_mount(&path).status(&Check::default()).0["test"],
            "missing"
        );
    }
}
