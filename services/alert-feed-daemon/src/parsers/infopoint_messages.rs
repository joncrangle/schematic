//! Twin of the Core InfoPoint `PublicMessages` normalizer. Serves Core's generic notices.
use super::strip_html::{is_js_space, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{DateTime, Datelike, Duration, SecondsFormat, TimeZone};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io,
    sync::LazyLock,
};

/// A .NET JSON date: UTC milliseconds followed by the publisher's offset.
static DOTNET_DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/Date\((-?[0-9]{1,15})([+-])([0-9]{2})([0-9]{2})\)/$").expect("valid pattern")
});
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

fn invalid() -> io::Error {
    io::Error::other("Invalid InfoPoint messages")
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

fn token(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            Some(text.trim_matches(is_js_space).to_owned()).filter(|text| !text.is_empty())
        }
        _ => integer(value).map(|number| number.to_string()),
    }
}

/// An absent or null text is blank; any other non-string is unreadable.
fn text<'a>(message: &'a Map<String, Value>, key: &str) -> Result<&'a str, io::Error> {
    match message.get(key) {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(text)) => Ok(text.trim_matches(is_js_space)),
        Some(_) => Err(invalid()),
    }
}

enum Bound {
    At(i64),
    Open,
    Unreadable,
}

/// The first instant of the published calendar day, or of the day after it.
fn day_boundary(value: Option<&Value>, zone: Zone, day_after: bool) -> Bound {
    match value {
        None | Some(Value::Null) => Bound::Open,
        Some(value) => stated_day(value, zone, day_after).unwrap_or(Bound::Unreadable),
    }
}

fn stated_day(value: &Value, zone: Zone, day_after: bool) -> Option<Bound> {
    let found = DOTNET_DATE.captures(value.as_str()?)?;
    let epoch: i64 = found[1].parse().ok()?;
    let (hours, minutes): (i64, i64) = (found[3].parse().ok()?, found[4].parse().ok()?);
    if hours > 14 || minutes > 59 {
        return None;
    }
    let sign = if &found[2] == "-" { -1 } else { 1 };
    let local = DateTime::from_timestamp_millis(epoch + sign * (hours * 60 + minutes) * 60_000)?;
    // .NET's minimum and maximum dates, shifted by an offset, stand for no bound.
    if matches!(local.year(), 0 | 1 | 9999 | 10_000) {
        return Some(Bound::Open);
    }
    if !(2000..9999).contains(&local.year()) {
        return None;
    }
    let mut date = local.date_naive();
    if day_after {
        date = date.checked_add_signed(Duration::days(1))?;
    }
    zone.from_local_datetime(&date.and_hms_opt(0, 0, 0)?)
        .earliest()
        .map(|instant| Bound::At(instant.timestamp_millis()))
}

fn rfc3339(millis: i64) -> Result<String, io::Error> {
    DateTime::from_timestamp_millis(millis)
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
        .ok_or_else(invalid)
}

/// A purely numeric route ID without its leading zeros, so `045` and `45` read as one route.
fn numeric_route_key(id: &str) -> Option<String> {
    (!id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| id.trim_start_matches('0'))
        .map(|digits| if digits.is_empty() { "0" } else { digits }.to_owned())
}

/// The seeded route IDs sharing each number, for an InfoPoint ID that drops a zero padding.
fn routes_by_number(known: &BTreeSet<String>) -> BTreeMap<String, Vec<&String>> {
    let mut by_number: BTreeMap<String, Vec<&String>> = BTreeMap::new();
    for id in known {
        if let Some(key) = numeric_route_key(id) {
            by_number.entry(key).or_default().push(id);
        }
    }
    by_number
}

/// The seeded ID for a listed route: an exact match, else the one ID with the same number.
fn seeded_route(
    route: String,
    known: &BTreeSet<String>,
    by_number: &BTreeMap<String, Vec<&String>>,
) -> Option<String> {
    if known.contains(&route) {
        return Some(route);
    }
    match by_number.get(&numeric_route_key(&route)?)?.as_slice() {
        [only] => Some((*only).clone()),
        _ => None,
    }
}

/// Every listed route, or `None` for the whole system: a message listing none,
/// or any route the static feed lacks, is never narrowed to the rest.
fn mapped_routes(
    listed: &[Value],
    known: Option<&BTreeSet<String>>,
    by_number: &BTreeMap<String, Vec<&String>>,
) -> Option<Vec<String>> {
    let known = known?;
    let mut routes: Vec<String> = Vec::new();
    for value in listed {
        let route = token(value).and_then(|route| seeded_route(route, known, by_number))?;
        if !routes.contains(&route) {
            routes.push(route);
        }
    }
    (!routes.is_empty()).then_some(routes)
}

/// Returns the notices and whether the read left something unconfirmed.
pub fn normalize(
    payload: &Value,
    zone: Zone,
    route_ids: Option<&BTreeSet<String>>,
) -> Result<(Value, bool), io::Error> {
    let messages = payload.as_array().ok_or_else(invalid)?;
    // No capture shows how a quiet board answers, so an empty list never proves one.
    let mut partial = messages.is_empty();
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    let by_number = route_ids.map(routes_by_number).unwrap_or_default();
    let mut alerts = Vec::new();
    for message in messages {
        let message = message.as_object().ok_or_else(invalid)?;
        let identity = match message.get("MessageId") {
            Some(value) => token(value).ok_or_else(invalid)?,
            None => return Err(invalid()),
        };
        let listed: &[Value] = match message.get("Routes") {
            None | Some(Value::Null) => &[],
            Some(Value::Array(routes)) => routes,
            Some(_) => return Err(invalid()),
        };
        let readable = |key| {
            text(message, key).map(|raw| {
                if strip_html(raw).trim().is_empty() {
                    ""
                } else {
                    raw
                }
            })
        };
        let (header, body) = (readable("Header")?, readable("Message")?);
        let url = text(message, "URL")?;
        let title = if header.is_empty() { body } else { header };
        if title.is_empty() {
            return Err(invalid());
        }
        let count = seen.entry(identity.clone()).or_default();
        *count += 1;
        let id = if *count > 1 {
            format!("{identity}#{count}")
        } else {
            identity
        };
        let detail = if !body.is_empty() && strip_html(body) != strip_html(title) {
            body
        } else {
            ""
        };
        let description = [detail, url]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let start = day_boundary(message.get("FromDate"), zone, false);
        let end = day_boundary(message.get("ToDate"), zone, true);
        let reversed = matches!((&start, &end), (Bound::At(start), Bound::At(end)) if end <= start);
        let unreadable =
            reversed || matches!(start, Bound::Unreadable) || matches!(end, Bound::Unreadable);
        let routes = mapped_routes(listed, route_ids, &by_number);
        // Without static routes, a routed notice is wider than published until a later read.
        partial |= unreadable || (route_ids.is_none() && !listed.is_empty());
        // Messages select no stops, so wording never bounds one to a station.
        let mut alert = json!({"id": id, "title": title, "stopScoped": false});
        if !description.is_empty() {
            alert["description"] = json!(description);
        }
        if let Some(effect) = message.get("Effect").and_then(integer) {
            alert["effect"] = json!(effect);
        }
        if let Bound::At(start) = start
            && !reversed
        {
            alert["start_time"] = json!(rfc3339(start)?);
        }
        if let Bound::At(end) = end
            && !reversed
        {
            alert["expires_at"] = json!(rfc3339(end)?);
        }
        match routes {
            Some(routes) => alert["routes"] = json!(routes),
            None => {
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
        .and_then(|payload| normalize(&payload, zone, Some(route_ids)))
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
            "../../../../tests/fixtures/infopoint-public-messages/contract.json"
        ))
        .unwrap();
        let read = |case: &Value| {
            let zone = Zone::from_str(case["timeZone"].as_str().unwrap()).unwrap();
            let routes: Option<BTreeSet<String>> = case["routeIds"].as_array().map(|ids| {
                ids.iter()
                    .map(|id| id.as_str().unwrap().to_owned())
                    .collect()
            });
            normalize(&case["payload"], zone, routes.as_ref())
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
        let truncated = r#"[{"MessageId":1,"Header":"Fictional"#;
        let notice = r#"[{"MessageId":1,"Header":"Fictional notice","Routes":[7],"ToDate":"/Date(1899957600000-0600)/"}]"#;
        let marked = format!("\u{feff}{notice}");
        for (status, body, expected) in [
            ("503 Service Unavailable", notice, None),
            ("200 OK", truncated, None),
            ("200 OK", "", None),
            ("200 OK", "<html></html>", None),
            ("200 OK", "[]", Some(true)),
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
                &format!("http://{address}/messages"),
                Zone::from_str("America/Chicago").unwrap(),
                &BTreeSet::from(["7".to_owned()]),
            )
            .await;
            assert_eq!(
                outcome.as_ref().ok().map(|outcome| outcome.partial),
                expected,
                "{status} {body}"
            );
            if let Some(false) = expected {
                let served: Value = serde_json::from_slice(&outcome.unwrap().bytes).unwrap();
                assert!(served[0]["expires_at"].is_string());
                assert_eq!(served[0]["routes"], json!(["7"]));
            }
            server.await.unwrap();
        }
    }
}
