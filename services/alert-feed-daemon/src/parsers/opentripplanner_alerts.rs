//! Twin of the Core OpenTripPlanner subway alert normalizer.
use super::strip_html::is_js_space;
use chrono::{DateTime, SecondsFormat};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io;

#[derive(Deserialize)]
struct Entity {
    #[serde(rename = "__typename")]
    typename: String,
    #[serde(rename = "gtfsId")]
    gtfs_id: Option<String>,
    name: Option<String>,
    #[serde(rename = "shortName")]
    short_name: Option<String>,
    mode: Option<String>,
    #[serde(rename = "vehicleMode")]
    vehicle_mode: Option<String>,
}

fn invalid() -> io::Error {
    io::Error::other("Unreadable OpenTripPlanner alerts")
}

/// A field the planner always publishes, where `null` is a value and absence is not.
fn nullable<'a, T: Deserialize<'a>>(row: &'a Value, key: &str) -> Option<Option<T>> {
    Option::<T>::deserialize(row.get(key)?).ok()
}

fn instant(seconds: i64) -> Option<String> {
    DateTime::from_timestamp(seconds, 0).map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true))
}

/// `Some(None)` names only other modes; `None` is a row that can't be read.
fn read(row: &Value) -> Option<Option<Value>> {
    let id = row.get("id")?.as_str()?;
    let header: Option<String> = nullable(row, "alertHeaderText")?;
    let description = row
        .get("alertDescriptionText")?
        .as_str()?
        .trim_matches(is_js_space);
    let effect: Option<String> = nullable(row, "alertEffect")?;
    let start: Option<i64> = nullable(row, "effectiveStartDate")?;
    let end: Option<i64> = nullable(row, "effectiveEndDate")?;
    let entities = Vec::<Entity>::deserialize(row.get("entities")?).ok()?;
    if description.is_empty() {
        return None;
    }
    let is_subway = |value: &Option<String>| value.as_deref() == Some("SUBWAY");
    if !entities.is_empty()
        && !entities
            .iter()
            .any(|entity| is_subway(&entity.mode) || is_subway(&entity.vehicle_mode))
    {
        return Some(None);
    }
    let routes: Vec<&str> = entities
        .iter()
        .filter(|entity| entity.typename == "Route" && is_subway(&entity.mode))
        .filter_map(|entity| entity.short_name.as_deref())
        .filter(|name| !name.is_empty())
        .collect();
    let stops: Vec<(&str, &str)> = entities
        .iter()
        .filter(|entity| entity.typename == "Stop")
        .filter_map(|entity| Some((entity.gtfs_id.as_deref()?, entity.name.as_deref()?)))
        .filter(|(id, name)| !id.is_empty() && !name.is_empty())
        .collect();
    let is_access = effect.as_deref() == Some("ACCESSIBILITY_ISSUE");
    let title = header
        .as_deref()
        .map(|value| value.trim_matches(is_js_space))
        .filter(|value| !value.is_empty())
        .unwrap_or(description);
    let stop_scoped = routes.is_empty() && !stops.is_empty();
    let mut alert = json!({
        "id": id,
        "title": title,
        "description": description,
        "category": if is_access { "accessibility" } else { "service" },
        "effect": effect.as_deref().unwrap_or("UNKNOWN_EFFECT"),
        "stopScoped": stop_scoped,
    });
    if let Some(start) = start {
        alert["start_time"] = json!(instant(start)?);
    }
    if let Some(end) = end {
        alert["expires_at"] = json!(instant(end)?);
    }
    if !routes.is_empty() {
        alert["routes"] = json!(routes);
    }
    if !stops.is_empty() {
        alert["stops"] = json!(stops.iter().map(|(_, name)| name).collect::<Vec<_>>());
    }
    if stop_scoped {
        alert["targets"] = json!(
            stops
                .iter()
                .map(|(id, _)| json!({"stopId": id.split_once(':').map_or(*id, |(_, rest)| rest)}))
                .collect::<Vec<_>>()
        );
    }
    Some(Some(alert))
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    // GraphQL answers 200 for a failed resolver, which must not read as a quiet board.
    match payload.get("errors") {
        None => {}
        Some(Value::Array(errors)) if errors.is_empty() => {}
        _ => return Err(invalid()),
    }
    let rows = payload
        .pointer("/data/alerts")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let read: Vec<_> = rows.iter().map(read).collect();
    let unread = read.iter().filter(|row| row.is_none()).count();
    if unread > 0 && unread == rows.len() {
        return Err(invalid());
    }
    let alerts: Vec<Value> = read.into_iter().flatten().flatten().collect();
    Ok(json!({"alerts": alerts, "partial": unread > 0}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_subway_alerts_and_fails_on_errors() {
        let payload: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/opentripplanner-alerts/contract.json"
        ))
        .unwrap();
        assert_eq!(normalize(&payload["input"]).unwrap(), payload["output"]);
        assert!(normalize(&json!({"errors": [{}], "data": {"alerts": []}})).is_err());
        assert!(normalize(&json!({"data": {}})).is_err());
    }
}
