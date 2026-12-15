//! Twin of the Core Connexionz `ServiceAlert` normalizer. Serves Core's generic notices.
use super::strip_html::is_js_space;
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{DateTime, Duration, NaiveDate, SecondsFormat, TimeZone};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io,
    sync::LazyLock,
};

const CATEGORY: &str = "connexionz-service-alerts";
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

static OPEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^until +further +notice\.?$").expect("valid pattern"));
/// Dates are month first, as the published United States boards write them.
static UNTIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^until +([0-9]{1,2})/([0-9]{1,2})/([0-9]{4})\.?$").expect("valid pattern")
});

fn invalid() -> io::Error {
    io::Error::other("Invalid Connexionz alerts")
}

fn integer(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| {
            value
                .as_f64()
                .filter(|number| number.fract() == 0.0)
                .map(|number| number as i64)
        })
        .filter(|number| number.unsigned_abs() <= MAX_SAFE_INTEGER as u64)
}

/// An absent or null text is blank; any other non-string is unreadable.
fn text<'a>(notice: &'a Map<String, Value>, key: &str) -> Result<&'a str, io::Error> {
    match notice.get(key) {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(text)) => Ok(text.trim_matches(is_js_space)),
        Some(_) => Err(invalid()),
    }
}

enum End {
    At(i64),
    Open,
    Unreadable,
}

/// The end of the stated last day.
fn end(value: Option<&Value>, zone: Zone) -> End {
    let text = match value {
        None | Some(Value::Null) => return End::Open,
        Some(Value::String(text)) => text.trim_matches(is_js_space),
        Some(_) => return End::Unreadable,
    };
    if text.is_empty() || OPEN.is_match(text) {
        return End::Open;
    }
    stated_end(text, zone).map_or(End::Unreadable, End::At)
}

fn stated_end(text: &str, zone: Zone) -> Option<i64> {
    let found = UNTIL.captures(text)?;
    let year: i32 = found[3].parse().ok()?;
    if year < 2000 {
        return None;
    }
    let date = NaiveDate::from_ymd_opt(year, found[1].parse().ok()?, found[2].parse().ok()?)?
        .checked_add_signed(Duration::days(1))?;
    zone.from_local_datetime(&date.and_hms_opt(0, 0, 0)?)
        .earliest()
        .map(|instant| instant.timestamp_millis())
}

enum Routes {
    Listed(Vec<String>),
    None,
    Unreadable,
}

/// Only a fully read list narrows a notice.
fn routes(value: Option<&Value>) -> Routes {
    let items = match value {
        None | Some(Value::Null) => return Routes::None,
        Some(Value::Object(routes)) => match routes.get("Items") {
            None | Some(Value::Null) => return Routes::None,
            Some(Value::Array(items)) => items,
            Some(_) => return Routes::Unreadable,
        },
        Some(_) => return Routes::Unreadable,
    };
    if items.is_empty() {
        return Routes::None;
    }
    let mut ids: Vec<String> = Vec::new();
    for item in items {
        let id = item
            .get("No")
            .and_then(Value::as_str)
            .map(|no| no.trim_matches(is_js_space))
            .filter(|no| !no.is_empty());
        let Some(id) = id else {
            return Routes::Unreadable;
        };
        if !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_owned());
        }
    }
    Routes::Listed(ids)
}

/// Returns one project's notices and whether the read left something unconfirmed.
pub fn normalize(
    payload: &Value,
    project_tag: i64,
    zone: Zone,
    route_ids: &BTreeSet<String>,
) -> Result<(Value, bool), io::Error> {
    let projects = payload
        .get("Projects")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let mut notices: Vec<&Map<String, Value>> = Vec::new();
    // Every project must read: an unreadable one could be the project asked for.
    for project in projects {
        let tag = project.get("Tag").and_then(integer).ok_or_else(invalid)?;
        let listed = project
            .get("Alerts")
            .and_then(Value::as_array)
            .ok_or_else(invalid)?;
        for notice in listed {
            let notice = notice.as_object().ok_or_else(invalid)?;
            text(notice, "Title")?;
            text(notice, "Detail")?;
            if tag == project_tag {
                notices.push(notice);
            }
        }
    }
    // No capture shows how a quiet project answers, so no notices never proves one.
    let mut partial = notices.is_empty();
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    let mut alerts = Vec::new();
    for notice in notices {
        let detail = text(notice, "Detail")?;
        let title = match text(notice, "Title")? {
            "" => detail,
            title => title,
        };
        if title.is_empty() {
            return Err(invalid());
        }
        let identity = format!("{project_tag}:{title}");
        let count = seen.entry(identity.clone()).or_default();
        *count += 1;
        let id = if *count > 1 {
            format!("{identity}#{count}")
        } else {
            identity
        };
        // Notices select no stops, so wording never bounds one to a station.
        let mut alert =
            json!({"id": id, "title": title, "category": CATEGORY, "stopScoped": false});
        if !detail.is_empty() && detail != title {
            alert["description"] = json!(detail);
        }
        match end(notice.get("Duration"), zone) {
            End::At(millis) => {
                let date = DateTime::from_timestamp_millis(millis).ok_or_else(invalid)?;
                alert["expires_at"] = json!(date.to_rfc3339_opts(SecondsFormat::Millis, true));
            }
            End::Open => {}
            End::Unreadable => partial = true,
        }
        let listed = routes(notice.get("Routes"));
        partial |= matches!(listed, Routes::Unreadable);
        match listed {
            // A route the static feed lacks would leave its notice on no line at all.
            Routes::Listed(ids) if ids.iter().all(|id| route_ids.contains(id)) => {
                alert["routes"] = json!(ids);
            }
            _ => {
                alert["affectsAllRoutes"] = json!(true);
                alert["agencyWide"] = json!(true);
            }
        }
        alerts.push(alert);
    }
    Ok((Value::Array(alerts), partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    project_tag: i64,
    zone: Zone,
    route_ids: &BTreeSet<String>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let bytes = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    // Core's text decoding drops a byte-order mark and replaces invalid UTF-8.
    let text = String::from_utf8_lossy(&bytes);
    let (document, partial) = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text))
        .map_err(io::Error::from)
        .and_then(|payload| normalize(&payload, project_tag, zone, route_ids))
        .map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&document)?),
        partial,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn matches_the_shared_parity_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/connexionz-service-alerts/contract.json"
        ))
        .unwrap();
        let read = |case: &Value| {
            normalize(
                &case["payload"],
                case["projectTag"].as_i64().unwrap(),
                Zone::from_str(case["timeZone"].as_str().unwrap()).unwrap(),
                &serde_json::from_value(case["routeIds"].clone()).unwrap(),
            )
        };
        for case in contract["valid"].as_array().unwrap() {
            let (alerts, partial) = read(case).unwrap();
            assert_eq!(
                json!({"alerts": alerts, "partial": partial}),
                case["expected"],
                "{}",
                case["name"]
            );
        }
        for case in contract["invalid"].as_array().unwrap() {
            assert!(read(case).is_err(), "{}", case["name"]);
        }
    }

    #[tokio::test]
    async fn fails_or_marks_partial_every_read_that_proves_nothing() {
        let notice = r#"{"Projects":[{"Tag":7,"Alerts":[{"Title":"Fictional notice"}]}]}"#;
        let marked = format!("\u{feff}{notice}");
        for (status, body, expected) in [
            ("503 Service Unavailable", notice, None),
            ("200 OK", r#"{"Projects":[{"Tag":7,"Alerts":[{"Ti"#, None),
            ("200 OK", "", None),
            ("200 OK", "<html></html>", None),
            ("200 OK", r#"{"Projects":[]}"#, Some(true)),
            ("200 OK", notice, Some(false)),
            ("200 OK", marked.as_str(), Some(false)),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let sent = body.to_owned();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0; 2048];
                let _ = socket.read(&mut request).await.unwrap();
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sent}",
                    sent.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            });
            let outcome = scrape(
                &crate::upstream::Client::new(),
                &format!("http://{address}/alerts"),
                7,
                Zone::from_str("America/Denver").unwrap(),
                &BTreeSet::new(),
            )
            .await;
            assert_eq!(
                outcome.as_ref().ok().map(|outcome| outcome.partial),
                expected,
                "{status} {body}"
            );
            server.await.unwrap();
        }
    }
}
