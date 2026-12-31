//! Loopback-only, explicit operator fixture probe. Not an Agency CLI route.

#[cfg(target_os = "linux")]
fn main() -> Result<(), String> {
    use std::{env, net::SocketAddr, path::Path};

    const USAGE: &str = "Usage: hosting-read-staging LOOPBACK_ADDRESS TEST_TLS_NAME CA_PEM PROOF_JSON";
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [address, tls_name, ca, proof] = args.as_slice() else {
        return Err(USAGE.into());
    };
    let address: SocketAddr = address
        .to_str()
        .ok_or(USAGE)?
        .parse()
        .map_err(|_| USAGE)?;
    let receipt = cloudroom::hosting_provider::staging::probe_fixture(
        address,
        tls_name.to_str().ok_or(USAGE)?,
        Path::new(ca),
        Path::new(proof),
    )
    .map_err(|error| format!("Hosting staging read blocked: {error:?}"))?;
    println!(
        "{}",
        serde_json::to_string(&receipt).map_err(|_| "Cannot encode fixture receipt")?
    );
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("The isolated Hestia hosting example requires Linux.");
    std::process::exit(1);
}
