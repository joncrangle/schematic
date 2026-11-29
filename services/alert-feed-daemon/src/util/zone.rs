//! Operator time zones, resolved from the tzdata compiled into the binary.

use chrono::{
    Datelike, FixedOffset, MappedLocalTime, NaiveDate, NaiveDateTime, NaiveTime, Offset, TimeZone,
    Timelike,
};
use jiff::{Timestamp, civil, tz};
use std::{error::Error, fmt, str::FromStr, sync::LazyLock};

// The runtime image ships no zoneinfo, so the host's database is never consulted.
static DATABASE: LazyLock<tz::TimeZoneDatabase> = LazyLock::new(tz::TimeZoneDatabase::bundled);

/// An IANA time zone, usable wherever chrono expects a [`TimeZone`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Zone(&'static str);

impl Zone {
    pub const UTC: Zone = Zone("UTC");
    pub const TORONTO: Zone = Zone("America/Toronto");

    /// Reads a wall clock, moving one skipped by a transition forward and taking
    /// the first of a repeated one.
    pub fn compatible_timestamp(self, local: NaiveDateTime) -> Option<i64> {
        self.rules()
            .to_ambiguous_timestamp(civil_time(local)?)
            .compatible()
            .ok()
            .map(Timestamp::as_second)
    }

    fn rules(self) -> tz::TimeZone {
        DATABASE
            .get(self.0)
            .expect("zone exists in the bundled tzdb")
    }

    fn offset(self, offset: tz::Offset) -> ZoneOffset {
        ZoneOffset {
            zone: self,
            fixed: FixedOffset::east_opt(offset.seconds()).expect("offset is under a day"),
        }
    }
}

fn civil_time(local: NaiveDateTime) -> Option<civil::DateTime> {
    // Transitions fall on whole seconds, so the fraction cannot change the offset.
    civil::DateTime::new(
        i16::try_from(local.year()).ok()?,
        local.month() as i8,
        local.day() as i8,
        local.hour() as i8,
        local.minute() as i8,
        local.second() as i8,
        0,
    )
    .ok()
}

#[derive(Debug)]
pub struct UnknownZone;

impl fmt::Display for UnknownZone {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("unknown time zone")
    }
}

impl Error for UnknownZone {}

impl FromStr for Zone {
    type Err = UnknownZone;

    fn from_str(name: &str) -> Result<Self, Self::Err> {
        jiff_tzdb::get(name)
            .map(|(canonical, _)| Zone(canonical))
            .ok_or(UnknownZone)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ZoneOffset {
    zone: Zone,
    fixed: FixedOffset,
}

impl Offset for ZoneOffset {
    fn fix(&self) -> FixedOffset {
        self.fixed
    }
}

impl fmt::Display for ZoneOffset {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.fixed, formatter)
    }
}

impl TimeZone for Zone {
    type Offset = ZoneOffset;

    fn from_offset(offset: &ZoneOffset) -> Self {
        offset.zone
    }

    fn offset_from_local_date(&self, local: &NaiveDate) -> MappedLocalTime<ZoneOffset> {
        self.offset_from_local_datetime(&local.and_time(NaiveTime::MIN))
    }

    fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> MappedLocalTime<ZoneOffset> {
        let Some(wall) = civil_time(*local) else {
            return MappedLocalTime::None;
        };
        match self.rules().to_ambiguous_timestamp(wall).offset() {
            tz::AmbiguousOffset::Unambiguous { offset } => {
                MappedLocalTime::Single(self.offset(offset))
            }
            tz::AmbiguousOffset::Gap { .. } => MappedLocalTime::None,
            tz::AmbiguousOffset::Fold { before, after } => {
                MappedLocalTime::Ambiguous(self.offset(before), self.offset(after))
            }
        }
    }

    fn offset_from_utc_date(&self, utc: &NaiveDate) -> ZoneOffset {
        self.offset_from_utc_datetime(&utc.and_time(NaiveTime::MIN))
    }

    fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> ZoneOffset {
        let seconds = utc
            .and_utc()
            .timestamp()
            .clamp(Timestamp::MIN.as_second(), Timestamp::MAX.as_second());
        let instant = Timestamp::from_second(seconds).expect("clamped to the supported range");
        self.offset(self.rules().to_offset(instant))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve(zone: Zone, local: &str) -> MappedLocalTime<i64> {
        zone.from_local_datetime(&local.parse().unwrap())
            .map(|time| time.timestamp())
    }

    #[test]
    fn rejects_skipped_clocks_and_orders_repeated_ones() {
        assert_eq!(
            resolve(Zone::TORONTO, "2026-03-08T02:30:00"),
            MappedLocalTime::None
        );
        assert_eq!(
            resolve(Zone::TORONTO, "2026-11-01T01:30:00"),
            MappedLocalTime::Ambiguous(1793511000, 1793514600)
        );
    }

    #[test]
    fn reads_names_without_regard_to_case_and_rejects_unknown_ones() {
        assert_eq!("america/toronto".parse::<Zone>().unwrap(), Zone::TORONTO);
        assert!("Not/A_Timezone".parse::<Zone>().is_err());
    }
}
