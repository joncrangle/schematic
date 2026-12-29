use std::io;

use chrono::{Datelike, Duration, NaiveDateTime, NaiveTime};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::strip_html::is_js_space;

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Notice {
    #[serde(default)]
    route_id: Value,
    #[serde(default)]
    stop_id: Value,
    title: Option<String>,
    brief: Option<String>,
    detail: Option<String>,
    start_date: Option<String>,
    end_date: Option<String>,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Unreadable service alerts")
}

fn trimmed(value: Option<&str>) -> Option<&str> {
    value
        .map(|text| text.trim_matches(is_js_space))
        .filter(|text| !text.is_empty())
}

/// Zero and blank both mean that the notice names none.
fn ids(value: &Value) -> Option<Vec<String>> {
    let text = match value {
        Value::Null => return Some(Vec::new()),
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => return None,
    };
    Some(
        text.split(',')
            .map(|id| id.trim_matches(is_js_space))
            .filter(|id| !id.is_empty() && *id != "0")
            .map(str::to_owned)
            .collect(),
    )
}

/// The year 1900 stands for no date.
fn date(value: Option<&str>) -> Option<Option<NaiveDateTime>> {
    let Some(text) = trimmed(value) else {
        return Some(None);
    };
    let time = NaiveDateTime::parse_from_str(text, "%m/%d/%Y %I:%M:%S %p").ok()?;
    Some((time.year() != 1900).then_some(time))
}

fn stamp(time: NaiveDateTime) -> String {
    time.format("%Y-%m-%dT%H:%M:%S.000Z").to_string()
}

fn read(row: &Value) -> Option<Value> {
    let row = Notice::deserialize(row).ok()?;
    let title = trimmed(row.title.as_deref())?;
    let routes = ids(&row.route_id)?;
    let stops = ids(&row.stop_id)?;
    let start = date(row.start_date.as_deref())?;
    // An end at midnight names a day, which the notice still covers.
    let end = date(row.end_date.as_deref())?.map(|end| {
        if end.time() == NaiveTime::MIN {
            end + Duration::days(1)
        } else {
            end
        }
    });
    let description = trimmed(row.brief.as_deref())
        .or(trimmed(row.detail.as_deref()))
        .unwrap_or(title);
    let mut alert = json!({"title": title, "description": description, "effect": "UNKNOWN_EFFECT"});
    // Lets a manifest rule tell a sister system's notice from one that names its routes.
    if routes.is_empty() && stops.is_empty() {
        alert["reason"] = json!("unscoped");
    }
    if !stops.is_empty() {
        alert["targets"] = stops
            .iter()
            .flat_map(|stop| {
                if routes.is_empty() {
                    vec![json!({"stopId": stop})]
                } else {
                    routes
                        .iter()
                        .map(|route| json!({"routeId": route, "stopId": stop}))
                        .collect()
                }
            })
            .collect();
    }
    if !routes.is_empty() {
        alert["routes"] = json!(routes);
    }
    let period: Map<String, Value> = [("start", start), ("end", end)]
        .into_iter()
        .filter_map(|(key, time)| Some((key.to_owned(), json!(stamp(time?)))))
        .collect();
    if !period.is_empty() {
        alert["activePeriod"] = Value::Object(period);
    }
    Some(alert)
}

/// Its times are the operator's wall clock, written here with a `Z`.
pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let rows = payload.as_array().ok_or_else(invalid)?;
    let alerts: Vec<_> = rows.iter().filter_map(read).collect();
    if !rows.is_empty() && alerts.is_empty() {
        return Err(invalid());
    }
    let partial = alerts.len() < rows.len();
    Ok(json!({"alerts": alerts, "partial": partial}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rt-service-alerts/contract.json"
        ))
        .unwrap();
        for case in contract.as_array().unwrap() {
            assert_eq!(normalize(&case["input"]).unwrap(), case["output"]);
        }
        assert!(normalize(&json!([{"Title": ""}])).is_err());
    }
}
