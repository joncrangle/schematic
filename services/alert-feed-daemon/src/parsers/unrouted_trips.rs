use super::strip_html::is_js_space;

/// Whether a trip some entry names has a route in none of its entries.
pub fn has_unrouted_trip<'a>(
    entries: impl Iterator<Item = (Option<&'a str>, Option<&'a str>)> + Clone,
) -> bool {
    let present = |value: Option<&'a str>| {
        value
            .map(|s| s.trim_matches(is_js_space))
            .filter(|s| !s.is_empty())
    };
    entries.clone().any(|(trip, _)| {
        present(trip).is_some_and(|trip| {
            !entries
                .clone()
                .any(|(other, route)| present(other) == Some(trip) && present(route).is_some())
        })
    })
}
