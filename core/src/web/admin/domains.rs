//! Operator inspection of the DNS names that belong to the bapX platform.
use super::{Failure, INVALID, MISSING, account_operator};
use crate::web::{APEX, APP, MEDIAHUB, PILOT_HOST, Site};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use hickory_resolver::{TokioResolver, config::ResolveHosts, proto::rr::RecordType};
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
            builder.build().map_err(|_| LOOKUP_FAILED)
        })
        .await?;
    Ok(Json(records(resolver, &name, kind).await?))
}

async fn records(resolver: &TokioResolver, name: &str, kind: RecordType) -> Result<Value, Failure> {
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        resolver.lookup(format!("{name}."), kind),
    )
    .await
    .map_err(|_| LOOKUP_FAILED)?;
    let mut records = Vec::new();
    let status = match result {
        Ok(answer) => {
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
    Ok(json!({"name":name,"type":kind.to_string(),"status":status,"records":records}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hickory_resolver::{
        config::{NameServerConfig, ResolverConfig},
        net::runtime::TokioRuntimeProvider,
        proto::{
            op::{Message, ResponseCode},
            rr::{RData, Record, rdata::A},
        },
    };
    use tokio::net::UdpSocket;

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
        let resolver = builder.build().unwrap();
        let fixture = tokio::spawn(async move {
            let mut buf = [0; 4096];
            loop {
                let (length, peer) = socket.recv_from(&mut buf).await.unwrap();
                let mut reply = Message::from_vec(&buf[..length]).unwrap().into_response();
                let query = &reply.queries[0];
                reply.metadata.authoritative = true;
                reply.metadata.recursion_available = true;
                match query.query_type {
                    RecordType::A => reply.answers.push(Record::from_rdata(
                        query.name.clone(),
                        300,
                        RData::A(A::new(192, 0, 2, 25)),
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
        assert_eq!(answer["records"][0]["value"], "192.0.2.25");
        assert_eq!(
            answer["records"][0]["name"]
                .as_str()
                .unwrap()
                .to_lowercase(),
            "bapx.in."
        );
        assert!(answer["records"][0]["ttl"].as_u64().unwrap() <= 300);
        let empty = records(&resolver, APEX, RecordType::MX).await.ok().unwrap();
        assert_eq!(empty["status"], "no_data");
        assert_eq!(empty["records"], json!([]));
        let missing = records(&resolver, "_dmarc.bapx.in", RecordType::TXT)
            .await
            .ok()
            .unwrap();
        assert_eq!(missing["status"], "not_found");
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
