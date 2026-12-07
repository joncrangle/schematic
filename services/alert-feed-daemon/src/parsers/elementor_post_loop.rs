//! Twin of `elementorPostLoopParser.ts` for WordPress Elementor post loops.
use super::news_flash_notices::{is_complete, rfc3339};
use super::strip_html::{collapse_line, is_js_space, strip_html};
use chrono::NaiveDate;
use regex::Regex;
use reqwest::Url;
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::io;

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

struct Post {
    title: String,
    description: String,
}

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

/// The HTML parser the TypeScript twin uses keeps `<template>` content out of the tree.
fn live(element: &ElementRef<'_>) -> bool {
    !element
        .ancestors()
        .filter_map(ElementRef::wrap)
        .any(|ancestor| ancestor.value().name() == "template")
}

/// Decodes an Elementor post loop; an odd item, an unread page or no posts fails the read.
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
    let (
        item_selector,
        time_selector,
        heading_selector,
        anchor_selector,
        next_selector,
        more_selector,
    ) = (
        selector(".e-loop-item"),
        selector("time"),
        selector(".elementor-heading-title"),
        selector("a.elementor-button-link"),
        // Yoast's rel=next and Elementor's pager links; its load-more anchor is read below.
        selector("link[rel~=\"next\" i], a[rel~=\"next\" i], a.page-numbers"),
        selector(".e-load-more-anchor"),
    );
    let items: Vec<_> = document.select(&item_selector).filter(live).collect();
    let base = Url::parse(source).map_err(io::Error::other)?;
    let post_date = Regex::new(r"^([A-Z][a-z]+) ([1-9][0-9]?), ([1-9][0-9]{3})$").unwrap();
    let mut posted_dates: Vec<i64> = Vec::new();
    let mut alerts: Vec<(String, Post)> = Vec::new();
    for item in items {
        let within = |selector: &Selector| -> Vec<ElementRef<'_>> {
            item.select(selector).filter(live).collect()
        };
        let (dates, headings, anchors) = (
            within(&time_selector),
            within(&heading_selector),
            within(&anchor_selector),
        );
        if dates.is_empty() && headings.is_empty() {
            let is_tile = anchors.len() == 1
                && anchors[0]
                    .value()
                    .attr("href")
                    .map(|href| href.trim_matches(is_js_space))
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
        let href = anchors[0]
            .value()
            .attr("href")
            .unwrap_or("")
            .trim_matches(is_js_space);
        if title.is_empty() || href.is_empty() {
            return Err(io::Error::other("Incomplete post"));
        }
        let incomplete = || io::Error::other("Incomplete post");
        let parts = post_date.captures(&date).ok_or_else(incomplete)?;
        let month = MONTHS
            .iter()
            .position(|name| *name == &parts[1])
            .ok_or_else(incomplete)?;
        // The listing gives a calendar day only, which is enough for an age limit.
        let posted_at = NaiveDate::from_ymd_opt(
            parts[3].parse().map_err(|_| incomplete())?,
            month as u32 + 1,
            parts[2].parse().map_err(|_| incomplete())?,
        )
        .and_then(|day| day.and_hms_opt(0, 0, 0))
        .ok_or_else(incomplete)?
        .and_utc()
        .timestamp_millis();
        posted_dates.push(posted_at);
        let past_limit =
            |at: i64| max_age_minutes.is_some_and(|m| (now - at) as f64 > m * 60_000.0);
        if past_limit(posted_at) {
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
    let Some(&oldest) = posted_dates.last() else {
        return Err(io::Error::other("No posts; recovery is unconfirmed"));
    };
    // Unread pages are safe only when the listing runs newest first and ends past the age limit.
    let reads_to_limit = max_age_minutes.is_some_and(|m| (now - oldest) as f64 > m * 60_000.0)
        && posted_dates.windows(2).all(|pair| pair[1] <= pair[0]);
    let more_pages = document.select(&next_selector).any(|node| live(&node))
        || document.select(&more_selector).any(|node| {
            live(&node)
                && node
                    .value()
                    .attr("data-next-page")
                    .is_some_and(|url| !url.trim_matches(is_js_space).is_empty())
        });
    if !reads_to_limit && more_pages {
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
