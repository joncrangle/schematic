//! Twin of the Core OpenTripPlanner alert normalizer.
use super::strip_html::is_js_space;
use chrono::{DateTime, SecondsFormat};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io;

#[derive(Deserialize)]
struct RouteRef {
    mode: Option<String>,
    #[serde(rename = "shortName")]
    short_name: Option<String>,
}

#[derive(Deserialize)]
struct StopRef {
    #[serde(rename = "gtfsId")]
    gtfs_id: Option<String>,
    name: Option<String>,
    #[serde(rename = "vehicleMode")]
    vehicle_mode: Option<String>,
    #[serde(rename = "locationType")]
    location_type: Option<String>,
}

#[derive(Deserialize)]
struct TripRef {
    route: RouteRef,
}

/// One member of the `AlertEntity` union, with the fields each type is asked for.
#[derive(Deserialize)]
struct Entity {
    #[serde(rename = "__typename")]
    typename: String,
    #[serde(flatten)]
    as_stop: StopRef,
    #[serde(flatten)]
    as_route: RouteRef,
    #[serde(rename = "routeType")]
    route_type: Option<i64>,
    route: Option<RouteRef>,
    trip: Option<TripRef>,
}

enum Scope<'a> {
    Route(&'a str),
    Stop(&'a str, &'a str),
    Network,
    Other,
}

fn filled(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|text| !text.is_empty())
}

/// The one mode an agency covers out of a planner's several.
#[derive(Clone, Copy)]
pub enum Mode {
    Subway,
    Bus,
}

impl Mode {
    fn covers(self, mode: &str) -> bool {
        match self {
            Mode::Subway => mode == "SUBWAY",
            Mode::Bus => matches!(mode, "BUS" | "COACH" | "TROLLEYBUS"),
        }
    }

    /// GTFS route types that are known to be another mode, basic and extended.
    fn is_other_route_type(self, kind: i64) -> bool {
        match self {
            Mode::Subway => matches!(kind, 0 | 2..=7 | 11 | 12 | 200..=299 | 700..=999),
            Mode::Bus => {
                matches!(kind, 0..=2 | 4..=7 | 12 | 100..=199 | 400..=499 | 900..=1399)
            }
        }
    }
}

fn route_scope(covered: Mode, route: Option<&RouteRef>) -> Scope<'_> {
    let Some((route, mode)) = route.and_then(|route| Some((route, filled(&route.mode)?))) else {
        return Scope::Network;
    };
    if !covered.covers(mode) {
        return Scope::Other;
    }
    filled(&route.short_name).map_or(Scope::Network, Scope::Route)
}

fn stop_scope(covered: Mode, stop: Option<&StopRef>) -> Scope<'_> {
    let Some(stop) = stop else {
        return Scope::Network;
    };
    // A station's mode is drawn from all its bays, so one shared by both modes reports either.
    if filled(&stop.vehicle_mode).is_some_and(|mode| !covered.covers(mode))
        && stop.location_type.as_deref() != Some("STATION")
    {
        return Scope::Other;
    }
    match (filled(&stop.gtfs_id), filled(&stop.name)) {
        (Some(id), Some(name)) => Scope::Stop(id, name),
        _ => Scope::Network,
    }
}

/// What one entity says the alert covers. Anything it doesn't say plainly is the whole network.
fn scope_of(covered: Mode, entity: &Entity) -> Scope<'_> {
    match entity.typename.as_str() {
        "Route" => route_scope(covered, Some(&entity.as_route)),
        "Stop" => stop_scope(covered, Some(&entity.as_stop)),
        "Pattern" | "StopOnRoute" | "Trip" => route_scope(covered, entity.route.as_ref()),
        "StopOnTrip" => route_scope(covered, entity.trip.as_ref().map(|trip| &trip.route)),
        "RouteType"
            if entity
                .route_type
                .is_some_and(|kind| covered.is_other_route_type(kind)) =>
        {
            Scope::Other
        }
        _ => Scope::Network,
    }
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
fn read(row: &Value, mode: Mode) -> Option<Option<Value>> {
    let id = row.get("id")?.as_str()?;
    let header: Option<String> = nullable(row, "alertHeaderText")?;
    let description: Option<String> = nullable(row, "alertDescriptionText")?;
    let effect: Option<String> = nullable(row, "alertEffect")?;
    let start: Option<i64> = nullable(row, "effectiveStartDate")?;
    let end: Option<i64> = nullable(row, "effectiveEndDate")?;
    let entities = Vec::<Entity>::deserialize(row.get("entities")?).ok()?;
    let trimmed = |value: &Option<String>| {
        value
            .as_deref()
            .map(|text| text.trim_matches(is_js_space).to_string())
            .filter(|text| !text.is_empty())
    };
    let header = trimmed(&header);
    let description = trimmed(&description).or_else(|| header.clone())?;
    let scopes: Vec<_> = entities
        .iter()
        .map(|entity| scope_of(mode, entity))
        .collect();
    if !scopes.is_empty() && scopes.iter().all(|scope| matches!(scope, Scope::Other)) {
        return Some(None);
    }
    let is_network =
        scopes.is_empty() || scopes.iter().any(|scope| matches!(scope, Scope::Network));
    let mut routes: Vec<&str> = Vec::new();
    let mut stops: Vec<(&str, &str)> = Vec::new();
    for scope in scopes.iter().filter(|_| !is_network) {
        match scope {
            Scope::Route(name) if !routes.contains(name) => routes.push(name),
            Scope::Stop(id, name) => stops.push((id, name)),
            _ => {}
        }
    }
    let is_access = effect.as_deref() == Some("ACCESSIBILITY_ISSUE");
    let stop_scoped = routes.is_empty() && !stops.is_empty();
    let mut alert = json!({
        "id": id,
        "title": header.as_deref().unwrap_or(&description),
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

pub fn normalize(payload: &Value, mode: Mode) -> Result<Value, io::Error> {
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
    let read: Vec<_> = rows.iter().map(|row| read(row, mode)).collect();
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
    fn keeps_one_modes_alerts_and_fails_on_errors() {
        let payload: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/opentripplanner-alerts/contract.json"
        ))
        .unwrap();
        let read = |mode| normalize(&payload["input"], mode).unwrap();
        assert_eq!(read(Mode::Subway), payload["output"]);
        assert_eq!(read(Mode::Bus), payload["busOutput"]);
        let failed = json!({"errors": [{}], "data": {"alerts": []}});
        assert!(normalize(&failed, Mode::Subway).is_err());
        assert!(normalize(&json!({"data": {}}), Mode::Subway).is_err());
    }
}
