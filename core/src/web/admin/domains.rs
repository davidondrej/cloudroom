//! Operator inspection of the DNS names that belong to the bapX platform.
use super::{Failure, INVALID, MISSING, account_operator};
use crate::web::{APEX, APP, MEDIAHUB, PILOT_HOST, Site};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use hickory_resolver::{
    TokioResolver,
    config::ResolveHosts,
    proto::rr::{Name, Record, RecordType},
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

const NAMES: &[&str] = &[
    APEX,
    "www.bapx.in",
    APP,
    "docs.bapx.in",
    MEDIAHUB,
    super::HOST,
    PILOT_HOST,
    "mail.bapx.in",
    "_dmarc.bapx.in",
];
const TYPES: &[RecordType] = &[
    RecordType::A,
    RecordType::AAAA,
    RecordType::CNAME,
    RecordType::NS,
    RecordType::MX,
    RecordType::TXT,
];
const LOOKUP_FAILED: Failure = Failure(
    StatusCode::SERVICE_UNAVAILABLE,
    "DNS lookup unavailable. Try again.",
);

pub(super) async fn catalog(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Failure> {
    account_operator(&site, &headers)?;
    Ok(Json(
        json!({ "names": NAMES, "types": TYPES.iter().map(ToString::to_string).collect::<Vec<_>>() }),
    ))
}

pub(super) async fn lookup(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    Path((name, kind)): Path<(String, String)>,
) -> Result<Json<Value>, Failure> {
    let admin = account_operator(&site, &headers)?;
    if !NAMES.contains(&name.as_str()) {
        return Err(MISSING);
    }
    let kind: RecordType = kind.parse().map_err(|_| INVALID)?;
    if !TYPES.contains(&kind) {
        return Err(INVALID);
    }

    let resolver = admin
        .dns
        .get_or_try_init(|| async {
            let mut builder = TokioResolver::builder_tokio().map_err(|_| LOOKUP_FAILED)?;
            builder.options_mut().use_hosts_file = ResolveHosts::Never;
            // Keep CNAME intermediates so an alias cannot appear to be a
            // direct record. This is still a cached recursive observation.
            builder.options_mut().preserve_intermediates = true;
            builder.build().map_err(|_| LOOKUP_FAILED)
        })
        .await?;
    Ok(Json(records(resolver, &name, kind).await?))
}

// Classify the owner of the returned records, not control of the domain.
// Recursive/cached answers are not authoritative ownership, ingress, TLS or
// mail-delivery proof, even when a record owner is an exact DNS name match.
fn answer_scope(owner: &Name, kind: RecordType, answers: &[Record]) -> &'static str {
    let mut matching = answers
        .iter()
        .filter(|record| record.record_type() == kind)
        .peekable();
    if matching.peek().is_none() {
        return "none";
    }
    if answers.iter().any(|record| {
        record.record_type() == RecordType::DNAME
            || (kind != RecordType::CNAME && record.record_type() == RecordType::CNAME)
    }) || matching.any(|record| &record.name != owner)
    {
        "indirect"
    } else {
        "direct"
    }
}

async fn records(resolver: &TokioResolver, name: &str, kind: RecordType) -> Result<Value, Failure> {
    let owner = Name::from_ascii(format!("{name}.")).map_err(|_| INVALID)?;
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        resolver.lookup(format!("{name}."), kind),
    )
    .await
    .map_err(|_| LOOKUP_FAILED)?;
    let mut records = Vec::new();
    let mut scope = "none";
    let status = match result {
        Ok(answer) => {
            scope = answer_scope(&owner, kind, answer.answers());
            for record in answer.answers() {
                if record.record_type() == kind {
                    records.push(json!({"name": record.name.to_string(), "value": record.data.to_string(), "ttl": record.ttl}));
                }
            }
            if records.is_empty() {
                "no_data"
            } else {
                "answered"
            }
        }
        Err(e) if e.is_nx_domain() => "not_found",
        Err(e) if e.is_no_records_found() => "no_data",
        Err(_) => return Err(LOOKUP_FAILED),
    };
    Ok(
        json!({"name":name,"type":kind.to_string(),"status":status,"records":records,"answerScope":scope}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use hickory_resolver::{
        config::{NameServerConfig, ResolverConfig},
        net::runtime::TokioRuntimeProvider,
        proto::{
            op::{Message, ResponseCode},
            rr::{
                RData,
                rdata::{A, CNAME, MX, TXT},
            },
        },
    };
    use tokio::net::UdpSocket;

    fn dmarc_txt() -> RData {
        RData::TXT(TXT::try_from("v=DMARC1; p=none".to_string()).unwrap())
    }

    #[test]
    fn wrong_owner_and_alias_cannot_be_direct_observations() {
        let owner = Name::from_ascii("_dmarc.bapx.in.").unwrap();
        let txt = |name: &str| {
            Record::from_rdata(
                Name::from_ascii(name).unwrap(),
                300,
                dmarc_txt(),
            )
        };
        let exact = txt("_DMARC.BAPX.IN.");
        let wrong = txt("_dmarc.bapx.in.example.test.");
        let alias = Record::from_rdata(
            owner.clone(),
            300,
            RData::CNAME(CNAME(
                Name::from_ascii("mail-target.example.test.").unwrap(),
            )),
        );
        assert_eq!(answer_scope(&owner, RecordType::TXT, &[]), "none");
        assert_eq!(
            answer_scope(&owner, RecordType::TXT, std::slice::from_ref(&exact)),
            "direct"
        );
        assert_eq!(
            answer_scope(&owner, RecordType::TXT, std::slice::from_ref(&wrong)),
            "indirect"
        );
        assert_eq!(
            answer_scope(&owner, RecordType::TXT, &[exact.clone(), wrong]),
            "indirect"
        );
        assert_eq!(
            answer_scope(&owner, RecordType::TXT, &[exact, alias]),
            "indirect"
        );
    }

    #[tokio::test]
    async fn distinguishes_dns_answers_absent_names_empty_record_sets_and_failures() {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        let mut server = NameServerConfig::udp(address.ip());
        server.connections[0].port = address.port();
        let config = ResolverConfig::from_name_servers(vec![server]);
        let mut builder =
            TokioResolver::builder_with_config(config, TokioRuntimeProvider::default());
        builder.options_mut().attempts = 1;
        builder.options_mut().use_hosts_file = ResolveHosts::Never;
        builder.options_mut().preserve_intermediates = true;
        let resolver = builder.build().unwrap();
        let fixture = tokio::spawn(async move {
            let mut buf = [0; 4096];
            loop {
                let (length, peer) = socket.recv_from(&mut buf).await.unwrap();
                let mut reply = Message::from_vec(&buf[..length]).unwrap().into_response();
                let query = &reply.queries[0];
                reply.metadata.authoritative = true;
                reply.metadata.recursion_available = true;
                let owner = query.name.to_string();
                let is_mail = owner.eq_ignore_ascii_case("mail.bapx.in.");
                let is_dmarc = owner.eq_ignore_ascii_case("_dmarc.bapx.in.");
                let is_apex = owner.eq_ignore_ascii_case("bapx.in.");
                match query.query_type {
                    RecordType::A if is_mail => {
                        let alias = Name::from_ascii("mail-target.example.test.").unwrap();
                        reply.answers.push(Record::from_rdata(
                            query.name.clone(),
                            300,
                            RData::CNAME(CNAME(alias.clone())),
                        ));
                        reply.answers.push(Record::from_rdata(
                            alias,
                            300,
                            RData::A(A::new(192, 0, 2, 30)),
                        ));
                    }
                    RecordType::CNAME if is_mail => {
                        reply.answers.push(Record::from_rdata(
                            query.name.clone(),
                            300,
                            RData::CNAME(CNAME(
                                Name::from_ascii("mail-target.example.test.").unwrap(),
                            )),
                        ));
                    }
                    RecordType::TXT if is_dmarc => {
                        reply.answers.push(Record::from_rdata(
                            Name::from_ascii("_DMARC.BAPX.IN.").unwrap(),
                            300,
                            dmarc_txt(),
                        ));
                    }
                    RecordType::A => reply.answers.push(Record::from_rdata(
                        query.name.clone(),
                        300,
                        RData::A(A::new(192, 0, 2, 25)),
                    )),
                    RecordType::MX if is_apex => reply.answers.push(Record::from_rdata(
                        query.name.clone(),
                        300,
                        RData::MX(MX::new(10, Name::from_ascii("mail.bapx.in.").unwrap())),
                    )),
                    RecordType::MX => {}
                    RecordType::TXT => reply.metadata.response_code = ResponseCode::NXDomain,
                    _ => reply.metadata.response_code = ResponseCode::ServFail,
                }
                socket
                    .send_to(&reply.to_vec().unwrap(), peer)
                    .await
                    .unwrap();
            }
        });
        let answer = records(&resolver, APEX, RecordType::A).await.ok().unwrap();
        assert_eq!(answer["status"], "answered");
        assert_eq!(answer["answerScope"], "direct");
        assert_eq!(answer["records"][0]["value"], "192.0.2.25");
        assert_eq!(
            answer["records"][0]["name"]
                .as_str()
                .unwrap()
                .to_lowercase(),
            "bapx.in."
        );
        assert!(answer["records"][0]["ttl"].as_u64().unwrap() <= 300);
        let mx = records(&resolver, APEX, RecordType::MX).await.ok().unwrap();
        assert_eq!(mx["status"], "answered");
        assert_eq!(mx["answerScope"], "direct");
        let empty = records(&resolver, "docs.bapx.in", RecordType::MX)
            .await
            .ok()
            .unwrap();
        assert_eq!(empty["status"], "no_data");
        assert_eq!(empty["records"], json!([]));
        assert_eq!(empty["answerScope"], "none");
        let dmarc = records(&resolver, "_dmarc.bapx.in", RecordType::TXT)
            .await
            .ok()
            .unwrap();
        assert_eq!(dmarc["status"], "answered");
        assert_eq!(dmarc["answerScope"], "direct");
        let alias = records(&resolver, "mail.bapx.in", RecordType::A)
            .await
            .ok()
            .unwrap();
        assert_eq!(alias["status"], "answered");
        assert_eq!(alias["answerScope"], "indirect");
        assert_eq!(alias["records"][0]["name"], "mail-target.example.test.");
        let cname = records(&resolver, "mail.bapx.in", RecordType::CNAME)
            .await
            .ok()
            .unwrap();
        assert_eq!(cname["status"], "answered");
        assert_eq!(cname["answerScope"], "direct");
        let missing = records(&resolver, "mail.bapx.in", RecordType::TXT)
            .await
            .ok()
            .unwrap();
        assert_eq!(missing["status"], "not_found");
        assert_eq!(missing["answerScope"], "none");
        assert_eq!(
            records(&resolver, APP, RecordType::NS)
                .await
                .err()
                .unwrap()
                .0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        fixture.abort();
    }
}
