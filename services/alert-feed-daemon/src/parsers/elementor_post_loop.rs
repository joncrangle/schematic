//! Twin of `elementorPostLoopParser.ts` for WordPress Elementor post loops.
use super::news_flash_notices::{is_complete, rfc3339};
use super::strip_html::{collapse_line, strip_html};
use chrono::NaiveDate;
use regex::Regex;
use reqwest::Url;
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::io;

struct Post {
    title: String,
    description: String,
}

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

/// Returns the alerts a post listing yields, in page order. A loop item with neither a
/// date nor a heading is skipped only when it is a lone link into a `/category/` listing.
/// A page without posts, a post or tile missing a part, or a page cut short fails. A
/// listing that links a next page fails unless a listed post is already past the age
/// limit, because posts on the unread page could still be current.
pub fn decode(
    html: &str,
    source: &str,
    now: i64,
    max_age_minutes: Option<f64>,
) -> Result<Value, io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated news page"));
    }
    let document = Html::parse_document(html);
    let selector = |name: &str| Selector::parse(name).unwrap();
    let (item_selector, time_selector, heading_selector, anchor_selector, next_selector) = (
        selector(".e-loop-item"),
        selector("time"),
        selector(".elementor-heading-title"),
        selector("a.elementor-button-link"),
        selector("link[rel~=\"next\" i], a[rel~=\"next\" i]"),
    );
    let items: Vec<_> = document.select(&item_selector).collect();
    let base = Url::parse(source).map_err(io::Error::other)?;
    let post_date = Regex::new(r"^[A-Z][a-z]+ [1-9][0-9]?, [0-9]{4}$").unwrap();
    let mut posts = 0;
    let mut aged_out = 0;
    let mut alerts: Vec<(String, Post)> = Vec::new();
    for item in items {
        let dates: Vec<_> = item.select(&time_selector).collect();
        let headings: Vec<_> = item.select(&heading_selector).collect();
        let anchors: Vec<_> = item.select(&anchor_selector).collect();
        if dates.is_empty() && headings.is_empty() {
            let is_tile = anchors.len() == 1
                && anchors[0]
                    .value()
                    .attr("href")
                    .map(str::trim)
                    .filter(|href| !href.is_empty())
                    .and_then(|href| base.join(href).ok())
                    .and_then(|link| {
                        link.path_segments()
                            .map(|mut segments| segments.any(|segment| segment == "category"))
                    })
                    .unwrap_or(false);
            if !is_tile {
                return Err(io::Error::other("Unrecognized post"));
            }
            continue;
        }
        if dates.len() != 1 || headings.len() != 1 || anchors.len() != 1 {
            return Err(io::Error::other("Unrecognized post"));
        }
        let date = plain(dates[0]);
        let title = plain(headings[0]);
        let href = anchors[0].value().attr("href").unwrap_or("").trim();
        if !post_date.is_match(&date) || title.is_empty() || href.is_empty() {
            return Err(io::Error::other("Incomplete post"));
        }
        posts += 1;
        // The listing gives a calendar day only. Day-level precision is enough for an age limit.
        let posted_at = NaiveDate::parse_from_str(&date, "%B %e, %Y")
            .map_err(io::Error::other)?
            .and_hms_opt(0, 0, 0)
            .ok_or_else(|| io::Error::other("Incomplete post"))?
            .and_utc()
            .timestamp_millis();
        if max_age_minutes.is_some_and(|minutes| (now - posted_at) as f64 > minutes * 60_000.0) {
            aged_out += 1;
            continue;
        }
        let link = base.join(href).map_err(io::Error::other)?;
        if link.scheme() != "https" && link.scheme() != "http" {
            return Err(io::Error::other("Unsupported post link"));
        }
        let id = link.to_string();
        let description = format!("Posted {date}.\n[Notice]({id})");
        if let Some((_, existing)) = alerts.iter().find(|(key, _)| *key == id) {
            if existing.title != title || existing.description != description {
                return Err(io::Error::other("Conflicting posts share a link"));
            }
            continue;
        }
        alerts.push((id, Post { title, description }));
    }
    if posts == 0 {
        return Err(io::Error::other("No posts; recovery is unconfirmed"));
    }
    if aged_out == 0 && document.select(&next_selector).next().is_some() {
        return Err(io::Error::other("Listing continues past the first page"));
    }
    Ok(Value::Array(
        alerts
            .into_iter()
            .map(|(id, post)| {
                json!({
                    "id": id,
                    "title": post.title,
                    "description": post.description,
                    "routes": [],
                    "start_time": rfc3339(0),
                })
            })
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_elementor_post_loop_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/elementor-post-loop/contract.json"
        ))
        .unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let now = chrono::DateTime::parse_from_rfc3339(contract["now"].as_str().unwrap())
                .unwrap()
                .timestamp_millis();
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                now,
                entry["maxAgeMinutes"].as_f64(),
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let alerts = result.unwrap();
            let expected: Vec<_> = entry["notices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|notice| {
                    json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "routes": notice["routeIds"],
                        "start_time": super::rfc3339(notice["startsAt"].as_i64().unwrap()),
                    })
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
        }
    }
}
