//! Twin of `namedRoutes.ts` for resolving the routes a notice names.
use super::strip_html::collapse_line;
use regex::Regex;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

type RouteNames = BTreeMap<String, Vec<String>>;

static MENTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?-u:\b)(?:(?:all|any|every|each) )?routes?:? #?([0-9]+[a-z]?(?: ?(?:,(?: ?(?:and|&))?|and|&|/|\+) ?[0-9]+[a-z]?)*)(?-u:\b)",
    )
    .unwrap()
});
/// A list that runs on names a route this reader can't.
static RUNS_ON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?: ?[&/+] ?[a-z0-9]|-[a-z0-9]| (?:and|or) | ?(?:-|to|through|thru) ?[0-9])")
        .unwrap()
});
static EVERY_ROUTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?-u:\b)(?:all|every|any|other|most|multiple|several|many) (?:[a-z0-9'-]+ ){0,2}(?:routes?|service|buses|lines)(?-u:\b)|(?-u:\b)system[ -]?wide(?-u:\b)",
    )
    .unwrap()
});
static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new("[0-9]+[a-z]?").unwrap());
static WORD_GAP: LazyLock<Regex> = LazyLock::new(|| Regex::new("[^a-z0-9]+").unwrap());
static LETTERS: LazyLock<Regex> = LazyLock::new(|| Regex::new("[A-Za-z]{2}").unwrap());

fn plain(text: &str) -> String {
    let ascii: String = text
        .to_lowercase()
        .chars()
        .map(|character| match character {
            '\u{2018}' | '\u{2019}' => '\'',
            '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
            other => other,
        })
        .collect();
    collapse_line(&ascii)
}

fn words(text: &str) -> String {
    format!(" {} ", WORD_GAP.replace_all(&plain(text), " ").trim())
}

/// Resolves published labels. One that names no declared route may be the wider half, so none
/// resolve.
pub fn routes_of_labels<'a>(
    labels: impl IntoIterator<Item = &'a str>,
    route_names: &RouteNames,
) -> BTreeSet<String> {
    let mut routes = BTreeSet::new();
    for label in labels {
        let name = plain(label);
        let mut is_known = false;
        for (id, aliases) in route_names {
            if aliases.iter().any(|alias| plain(alias) == name) {
                is_known = true;
                routes.insert(id.clone());
            }
        }
        if !is_known {
            return BTreeSet::new();
        }
    }
    routes
}

/// The routes a notice without tags is about, or none when that is in any doubt.
pub fn named_routes(title: &str, body: &str, route_names: &RouteNames) -> BTreeSet<String> {
    let mut labels = Vec::new();
    let mut is_titled = false;
    for (index, line) in std::iter::once(title).chain(body.split('\n')).enumerate() {
        let text = plain(line);
        for mention in MENTION.captures_iter(&text) {
            if RUNS_ON.is_match(&text[mention.get(0).unwrap().end()..]) {
                return BTreeSet::new();
            }
            is_titled |= index == 0;
            labels.extend(TOKEN.find_iter(&mention[1]).map(|m| m.as_str().to_owned()));
        }
        if EVERY_ROUTE.is_match(&MENTION.replace_all(&text, "<")) {
            return BTreeSet::new();
        }
    }
    if !is_titled {
        return BTreeSet::new();
    }
    let mut routes = routes_of_labels(labels.iter().map(String::as_str), route_names);
    if routes.is_empty() {
        return routes;
    }
    let text = words(&format!("{title} {body}"));
    for (id, aliases) in route_names {
        if aliases
            .iter()
            .any(|alias| LETTERS.is_match(alias) && text.contains(&words(alias)))
        {
            routes.insert(id.clone());
        }
    }
    routes
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_named_routes_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/named-routes/contract.json"
        ))
        .unwrap();
        let route_names = serde_json::from_value(contract["routeNames"].clone()).unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let text = |key: &str| entry[key].as_str().unwrap_or_default();
            let routes = super::named_routes(text("title"), text("body"), &route_names);
            assert_eq!(json!(routes), entry["routes"], "{entry}");
        }
    }
}
