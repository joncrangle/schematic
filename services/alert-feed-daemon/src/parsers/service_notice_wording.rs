//! Completeness and scope checks for service page notices.
//! Twin of `serviceNoticeWording.ts`.
use regex::Regex;
use std::sync::LazyLock;

/// The category that marks a notice restricting stops while routes keep running.
pub const STOP_NOTICE_CATEGORY: &str = "Stop notice";

static CLOSED_DOCUMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)</html\s*>(?:\s|<!--.*?-->)*$").unwrap());
static STOP_WORDING: LazyLock<[Regex; 5]> = LazyLock::new(|| {
    [
        r"(?i)\bstops?\b[^.!?;:\n]{0,160}?\b(?:closed|closures?|moved|moving|relocated|relocations?|suspended|unavailable|out of service|not (?:be )?(?:served|serviced|in service))\b",
        r"(?i)\b(?:closed|closure of|temporary|moved|relocated)\b[^.!?;:\n]{0,40}?\bstops?\b",
        r"(?i)\bno (?:(?:bus )?service|buses) (?:at|to)\b[^.!?;:\n]{0,80}?\b(?:stops?|(?:this|these) locations?)\b",
        r"(?i)\bno buses (?:will )?(?:be )?stop(?:s|ping)? at\b",
        r"(?i)\b(?:will not|won['’]t) (?:be )?(?:stop(?:ping)? at\b|serv(?:e|ing|icing)\b[^.!?;:\n]{0,80}?\b(?:stops?|(?:this|these) locations?)\b)",
    ]
    .map(|pattern| Regex::new(pattern).unwrap())
});
/// Street abbreviations whose period would otherwise end a sentence.
static ABBREVIATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(Ave|Blvd|St|Dr|Rd|Mt|Pl|Ct|Pkwy)\.").unwrap());
/// Wording that reaches whole routes, even beside a stop restriction.
static ROUTE_WIDE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|delay(?:s|ed)?|(?:all|any) (?:bus )?stops|stop(?:s|ping)? at (?:all|any)|routes? [0-9]{1,3}[a-z]{0,2} (?:service )?(?:is |are |will be |has been )?(?:suspended|cancell?ed))\b|(?:^|[.!?;,\n]\s*)(?:all )?(?:bus )?service (?:is |will be )?suspended\b").unwrap()
});
static OTHER_DISRUPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:closed|closures?|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|discontinued|no (?:[a-z0-9-]+ ){0,3}(?:service|buses|routes?)|(?:not|won['’]t) (?:be )?(?:operat(?:e|ing)|run(?:ning)?|servicing))\b").unwrap()
});
/// Wording that spares or restores service, so no named route can narrow a notice.
static SPARING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:except|but|other\s+than|excluding|with\s+the\s+exception\s+of|normally|as\s+(?:usual|normal|scheduled)|regular\s+service|unaffected|not\s+affected)\b").unwrap()
});
static ROUTE_FORMS: LazyLock<Regex> = LazyLock::new(|| {
    let route = r"[0-9]{1,3}[a-z]{0,2}\b";
    Regex::new(&format!(
        r"(?i)\bno\s+route\s+({route})\s+service\b|\broute\s+({route})\s+(?:detour\b|will\s+not\s+stop\s+at\b)|\broutes\s+({route}(?:(?:\s*[,&]\s*(?:and\s+)?|\s+and\s+){route})+)"
    ))
    .unwrap()
});
static ROUTE_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\broutes?\b").unwrap());

/// True when the notice must stay systemwide whatever routes it names.
pub fn spares_service(text: &str) -> bool {
    SPARING.is_match(text)
}

/// Route labels from unambiguous forms; none when any other wording names a route.
pub fn named_route_labels(text: &str) -> Vec<&str> {
    if spares_service(text) || ROUTE_WORD.is_match(&ROUTE_FORMS.replace_all(text, " ")) {
        return Vec::new();
    }
    ROUTE_FORMS
        .captures_iter(text)
        .filter_map(|found| found.iter().skip(1).flatten().next())
        .map(|label| label.as_str())
        .collect()
}

/// A page cut off in transit lacks its closing tag and must not read as complete.
pub fn is_closed_document(html: &str) -> bool {
    CLOSED_DOCUMENT.is_match(html)
}

/// True when every disruption the text states is a restriction on stops.
pub fn is_stop_only_notice(text: &str) -> bool {
    if ROUTE_WIDE.is_match(text) {
        return false;
    }
    let sentences = ABBREVIATION.replace_all(text, "$1");
    let mut rest = sentences.clone().into_owned();
    for pattern in STOP_WORDING.iter() {
        rest = pattern.replace_all(&rest, "\n").into_owned();
    }
    rest != sentences && !OTHER_DISRUPTION.is_match(&rest)
}
