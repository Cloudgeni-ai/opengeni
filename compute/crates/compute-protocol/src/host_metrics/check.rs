//! Checks a host's metrics export against the list ([`METRICS`](super::METRICS)), and
//! rebuilds it from what keeps to it.

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::{BOUNDS, CUMULATIVE, Joined, Kind, Label, Metric, OTHER, SERVICE};

/// What [`check`] kept of an export.
#[derive(Debug)]
pub struct Checked {
    /// The export to pass on, an OTLP/HTTP metrics export in JSON: the
    /// data points that keep to [`METRICS`](super::METRICS), under the host's own name.
    pub export: Vec<u8>,
    /// How many data points it kept.
    pub kept: u64,
    /// How many it left out as not being what hosts send.
    pub rejected: u64,
    /// Why the first one left out was.
    pub problem: Option<String>,
    /// How many carried a metric, label or value that is not listed.
    /// Those of an unlisted metric were left out, the others kept; none
    /// counts as rejected.
    pub unknown: u64,
    /// What was not listed: `metric`, `metric{label}` or
    /// `metric{label=value}`, at most [`UNKNOWN_NAMED`] of them and each
    /// part shortened. This is the host's own text, for a log only.
    pub unknown_names: BTreeSet<String>,
}

/// How many unlisted names [`check`] tells of.
pub const UNKNOWN_NAMED: usize = 32;
/// How many characters of each it tells.
const UNKNOWN_LENGTH: usize = 100;

/// Why [`check`] refused an export whole.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// It is not an OTLP metrics export in JSON, or does not say which
    /// host it is from.
    Malformed(String),
    /// It is from a host the sender is not.
    OtherHost(String),
}

/// Checks `export`, an OTLP/HTTP metrics export in JSON from a host that
/// proved it is one of `names`. Every resource must name that host in
/// `host.name`, or leave it out when there is only one. What keeps to
/// [`METRICS`](super::METRICS) is rebuilt under the host's name, with the service's own
/// name and scope and only the [`RESOURCE`](super::RESOURCE) attributes, so the series a
/// host's metrics make depend on nothing but its name and what keeps to
/// the list.
///
/// # Errors
///
/// [`Refused`] when the export is not one, or speaks for another host.
pub fn check(export: &[u8], names: &[String]) -> Result<Checked, Refused> {
    let export: In = serde_json::from_slice(export).map_err(|error| {
        Refused::Malformed(format!("not an OTLP metrics export in JSON: {error}"))
    })?;
    let mut checked = Checking::default();
    let mut resources = Vec::with_capacity(export.resource_metrics.len());
    for resource in export.resource_metrics {
        let host = host_of(&resource.resource.attributes, names)?;
        let attributes = vec![
            text("service.name", SERVICE),
            text("service.instance.id", &host),
            text("host.name", &host),
        ];
        let metrics = resource
            .scope_metrics
            .into_iter()
            .flat_map(|scope| scope.metrics)
            .filter_map(|metric| checked.metric(metric))
            .collect::<Vec<_>>();
        resources.push(OutResource {
            resource: OutAttributes { attributes },
            scope_metrics: vec![OutScope {
                scope: OutScopeName { name: SERVICE },
                metrics,
            }],
        });
    }
    let export = serde_json::to_vec(&Out {
        resource_metrics: resources,
    })
    .unwrap_or_default();
    Ok(Checked {
        export,
        kept: checked.kept,
        rejected: checked.rejected,
        problem: checked.problem,
        unknown: checked.unknown,
        unknown_names: checked.unknown_names,
    })
}

/// The host a resource is from.
fn host_of(attributes: &[KeyValue], names: &[String]) -> Result<String, Refused> {
    let claimed = attributes
        .iter()
        .find(|attribute| attribute.key == "host.name")
        .map(|attribute| attribute.value.string_value.as_deref().unwrap_or_default());
    match (claimed, names) {
        (Some(host), _) if names.iter().any(|name| name == host) => Ok(host.to_owned()),
        (Some(host), _) => Err(Refused::OtherHost(format!(
            "the certificate does not name {host}"
        ))),
        (None, [only]) => Ok(only.clone()),
        (None, _) => Err(Refused::Malformed(
            "every resource names its host in host.name".to_owned(),
        )),
    }
}

/// What is kept and left out so far.
#[derive(Default)]
struct Checking {
    kept: u64,
    rejected: u64,
    problem: Option<String>,
    unknown: u64,
    unknown_names: BTreeSet<String>,
}

/// One metric's data points, by the values of its labels.
type Points<P> = BTreeMap<Vec<&'static str>, P>;

impl Checking {
    fn reject(&mut self, points: usize, problem: impl FnOnce() -> String) {
        if points == 0 {
            return;
        }
        self.rejected += points as u64;
        if self.problem.is_none() {
            self.problem = Some(problem());
        }
    }

    /// Tells of something that is not listed.
    fn name_unknown(&mut self, name: impl FnOnce() -> String) {
        if self.unknown_names.len() < UNKNOWN_NAMED {
            self.unknown_names.insert(name());
        }
    }

    /// Keeps `point`, joined with the one already kept under the same
    /// label values, if there is one.
    fn keep<P>(
        &mut self,
        listed: &Metric,
        points: &mut Points<P>,
        values: Vec<&'static str>,
        point: P,
        join: impl FnOnce(&P, &P) -> Option<P>,
    ) {
        match points.entry(values) {
            Entry::Vacant(free) => {
                free.insert(point);
            }
            Entry::Occupied(mut kept) => {
                let Some(joined) = join(kept.get(), &point) else {
                    self.reject(1, || format!("{} data points do not add up", listed.name));
                    return;
                };
                kept.insert(joined);
            }
        }
        self.kept += 1;
    }

    /// The part of `metric` that keeps to its listing, if any does.
    fn metric(&mut self, metric: InMetric) -> Option<OutMetric> {
        let points = metric.points();
        let Some(listed) = super::metric(&metric.name) else {
            self.unknown += points as u64;
            self.name_unknown(|| shortened(&metric.name));
            return None;
        };
        let data = match (listed.kind, metric.sum, metric.gauge, metric.histogram) {
            (Kind::Sum, Some(sum), None, None)
                if sum.aggregation_temporality == CUMULATIVE && sum.is_monotonic =>
            {
                let data_points = self.numbers(listed, sum.data_points, true);
                (!data_points.is_empty()).then_some(OutData::Sum {
                    data_points,
                    aggregation_temporality: CUMULATIVE,
                    is_monotonic: true,
                })
            }
            (Kind::Gauge, None, Some(gauge), None) => {
                let data_points = self.numbers(listed, gauge.data_points, false);
                (!data_points.is_empty()).then_some(OutData::Gauge { data_points })
            }
            (Kind::Histogram, None, None, Some(histogram))
                if histogram.aggregation_temporality == CUMULATIVE =>
            {
                let data_points = self.histograms(listed, histogram.data_points);
                (!data_points.is_empty()).then_some(OutData::Histogram {
                    data_points,
                    aggregation_temporality: CUMULATIVE,
                })
            }
            _ => {
                self.reject(points, || {
                    format!("{} is not a cumulative {:?}", listed.name, listed.kind)
                });
                None
            }
        }?;
        Some(OutMetric {
            name: listed.name,
            unit: listed.unit,
            description: listed.description,
            data,
        })
    }

    fn numbers(&mut self, listed: &Metric, points: Vec<InNumber>, count: bool) -> Vec<OutNumber> {
        let mut kept = Points::new();
        for point in points {
            let value = match (point.as_int, point.as_double) {
                (Some(Int(whole)), None) if !count || whole >= 0 => {
                    Some(OutValue::AsInt(Int(whole)))
                }
                (None, Some(real)) if real.is_finite() && (!count || real >= 0.0) => {
                    Some(OutValue::AsDouble(real))
                }
                _ => None,
            };
            let Some(value) = value else {
                self.reject(1, || {
                    format!("a {} data point has no plain value", listed.name)
                });
                continue;
            };
            let Some(values) = self.labels(listed, &point.attributes) else {
                continue;
            };
            let point = OutNumber {
                attributes: labelled(listed, &values),
                start_time_unix_nano: point.start_time_unix_nano,
                time_unix_nano: point.time_unix_nano,
                value,
            };
            self.keep(listed, &mut kept, values, point, |kept, point| {
                kept.join(point, listed.joined)
            });
        }
        kept.into_values().collect()
    }

    fn histograms(&mut self, listed: &Metric, points: Vec<InHistogram>) -> Vec<OutHistogram> {
        let mut kept = Points::new();
        for point in points {
            let counted = point
                .bucket_counts
                .iter()
                .try_fold(0u64, |total, Int(count)| {
                    u64::try_from(*count)
                        .ok()
                        .and_then(|count| total.checked_add(count))
                });
            let shaped = point.explicit_bounds == BOUNDS
                && point.bucket_counts.len() == BOUNDS.len() + 1
                && counted.is_some()
                && u64::try_from(point.count.0).ok() == counted
                && point.sum.is_none_or(|sum| sum.is_finite() && sum >= 0.0);
            if !shaped {
                self.reject(1, || {
                    format!(
                        "a {} data point is not a histogram over the duration bounds",
                        listed.name
                    )
                });
                continue;
            }
            let Some(values) = self.labels(listed, &point.attributes) else {
                continue;
            };
            let point = OutHistogram {
                attributes: labelled(listed, &values),
                start_time_unix_nano: point.start_time_unix_nano,
                time_unix_nano: point.time_unix_nano,
                count: point.count,
                sum: point.sum,
                bucket_counts: point.bucket_counts,
                explicit_bounds: &BOUNDS,
            };
            self.keep(listed, &mut kept, values, point, OutHistogram::join);
        }
        kept.into_values().collect()
    }

    /// The values of a data point's labels, in the metric's order, when it
    /// carries each of them once as text. One that is not listed is
    /// [`OTHER`], and labels that are not the metric's are passed over.
    fn labels(&mut self, listed: &Metric, attributes: &[KeyValue]) -> Option<Vec<&'static str>> {
        let mut kept = Vec::with_capacity(listed.labels.len());
        for label in listed.labels {
            let mut sent = attributes
                .iter()
                .filter(|attribute| attribute.key == label.name);
            let value = match (sent.next(), sent.next()) {
                (Some(attribute), None) => attribute.value.string_value.as_deref(),
                _ => None,
            };
            let Some(value) = value else {
                self.reject(1, || {
                    format!(
                        "a {} data point does not have one {} in text",
                        listed.name, label.name
                    )
                });
                return None;
            };
            kept.push(label.listed(value).unwrap_or(OTHER));
        }
        let mut known = true;
        for KeyValue { key, value } in attributes {
            let value = value.string_value.as_deref().unwrap_or_default();
            match listed.labels.iter().find(|label| label.name == key) {
                Some(label) if label.listed(value).is_some() => continue,
                Some(label) => self.name_unknown(|| {
                    format!("{}{{{}={}}}", listed.name, label.name, shortened(value))
                }),
                None => self.name_unknown(|| format!("{}{{{}}}", listed.name, shortened(key))),
            }
            known = false;
        }
        self.unknown += u64::from(!known);
        Some(kept)
    }
}

impl Label {
    /// `value` as this label lists it, if it does.
    fn listed(&self, value: &str) -> Option<&'static str> {
        self.values.iter().find(|listed| **listed == value).copied()
    }
}

/// `metric`'s labels with `values`, as attributes.
fn labelled(metric: &Metric, values: &[&'static str]) -> Vec<KeyValue> {
    let labels = metric.labels.iter().zip(values);
    labels
        .map(|(label, value)| text(label.name, value))
        .collect()
}

fn shortened(name: &str) -> String {
    name.chars().take(UNKNOWN_LENGTH).collect()
}

/// A 64-bit integer, which OTLP's JSON mapping writes as a decimal string
/// and decoders also accept as a number.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Int(i64);

impl Int {
    fn plus(self, other: Self) -> Option<Self> {
        self.0.checked_add(other.0).map(Self)
    }
}

impl<'de> Deserialize<'de> for Int {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Either {
            Text(String),
            Number(i64),
        }
        match Either::deserialize(deserializer)? {
            Either::Number(number) => Ok(Self(number)),
            Either::Text(text) => text.parse().map(Self).map_err(serde::de::Error::custom),
        }
    }
}

impl Serialize for Int {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AnyValue {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    string_value: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct KeyValue {
    key: String,
    #[serde(default)]
    value: AnyValue,
}

fn text(key: &str, value: &str) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        value: AnyValue {
            string_value: Some(value.to_owned()),
        },
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct In {
    resource_metrics: Vec<InResource>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InResource {
    #[serde(default)]
    resource: InAttributes,
    #[serde(default)]
    scope_metrics: Vec<InScope>,
}

#[derive(Default, Deserialize)]
struct InAttributes {
    #[serde(default)]
    attributes: Vec<KeyValue>,
}

#[derive(Deserialize)]
struct InScope {
    #[serde(default)]
    metrics: Vec<InMetric>,
}

#[derive(Deserialize)]
struct InMetric {
    name: String,
    sum: Option<InSum>,
    gauge: Option<InGauge>,
    histogram: Option<InHistograms>,
}

impl InMetric {
    /// How many data points it holds, of whatever kinds.
    fn points(&self) -> usize {
        self.sum.as_ref().map_or(0, |sum| sum.data_points.len())
            + self
                .gauge
                .as_ref()
                .map_or(0, |gauge| gauge.data_points.len())
            + self
                .histogram
                .as_ref()
                .map_or(0, |histogram| histogram.data_points.len())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InSum {
    #[serde(default)]
    data_points: Vec<InNumber>,
    #[serde(default)]
    aggregation_temporality: u8,
    #[serde(default)]
    is_monotonic: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InGauge {
    #[serde(default)]
    data_points: Vec<InNumber>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InHistograms {
    #[serde(default)]
    data_points: Vec<InHistogram>,
    #[serde(default)]
    aggregation_temporality: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InNumber {
    #[serde(default)]
    attributes: Vec<KeyValue>,
    start_time_unix_nano: Option<Int>,
    time_unix_nano: Int,
    as_int: Option<Int>,
    as_double: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InHistogram {
    #[serde(default)]
    attributes: Vec<KeyValue>,
    start_time_unix_nano: Option<Int>,
    time_unix_nano: Int,
    count: Int,
    sum: Option<f64>,
    #[serde(default)]
    bucket_counts: Vec<Int>,
    #[serde(default)]
    explicit_bounds: Vec<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Out {
    resource_metrics: Vec<OutResource>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OutResource {
    resource: OutAttributes,
    scope_metrics: Vec<OutScope>,
}

#[derive(Serialize)]
struct OutAttributes {
    attributes: Vec<KeyValue>,
}

#[derive(Serialize)]
struct OutScope {
    scope: OutScopeName,
    metrics: Vec<OutMetric>,
}

#[derive(Serialize)]
struct OutScopeName {
    name: &'static str,
}

#[derive(Serialize)]
struct OutMetric {
    name: &'static str,
    unit: &'static str,
    description: &'static str,
    #[serde(flatten)]
    data: OutData,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum OutData {
    #[serde(rename_all = "camelCase")]
    Sum {
        data_points: Vec<OutNumber>,
        aggregation_temporality: u8,
        is_monotonic: bool,
    },
    #[serde(rename_all = "camelCase")]
    Gauge { data_points: Vec<OutNumber> },
    #[serde(rename_all = "camelCase")]
    Histogram {
        data_points: Vec<OutHistogram>,
        aggregation_temporality: u8,
    },
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum OutValue {
    AsInt(Int),
    AsDouble(f64),
}

/// The sum of two finite numbers, if that is one.
fn plus(one: f64, other: f64) -> Option<f64> {
    Some(one + other).filter(|sum| sum.is_finite())
}

/// When joined counts began: with the first of them.
fn began(one: Option<Int>, other: Option<Int>) -> Option<Int> {
    one.into_iter().chain(other).min()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OutNumber {
    attributes: Vec<KeyValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_time_unix_nano: Option<Int>,
    time_unix_nano: Int,
    #[serde(flatten)]
    value: OutValue,
}

impl OutNumber {
    /// This data point and `other`, which has the same labels, as one.
    /// `None` when they are not of one type, or too large together.
    fn join(&self, other: &Self, how: Joined) -> Option<Self> {
        let value = match (self.value, other.value, how) {
            (OutValue::AsInt(one), OutValue::AsInt(other), Joined::Added) => {
                OutValue::AsInt(one.plus(other)?)
            }
            (OutValue::AsInt(one), OutValue::AsInt(other), Joined::Largest) => {
                OutValue::AsInt(one.max(other))
            }
            (OutValue::AsInt(one), OutValue::AsInt(other), Joined::Smallest) => {
                OutValue::AsInt(one.min(other))
            }
            (OutValue::AsDouble(one), OutValue::AsDouble(other), Joined::Added) => {
                OutValue::AsDouble(plus(one, other)?)
            }
            (OutValue::AsDouble(one), OutValue::AsDouble(other), Joined::Largest) => {
                OutValue::AsDouble(one.max(other))
            }
            (OutValue::AsDouble(one), OutValue::AsDouble(other), Joined::Smallest) => {
                OutValue::AsDouble(one.min(other))
            }
            _ => return None,
        };
        Some(Self {
            attributes: self.attributes.clone(),
            start_time_unix_nano: began(self.start_time_unix_nano, other.start_time_unix_nano),
            time_unix_nano: self.time_unix_nano.max(other.time_unix_nano),
            value,
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OutHistogram {
    attributes: Vec<KeyValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_time_unix_nano: Option<Int>,
    time_unix_nano: Int,
    count: Int,
    #[serde(skip_serializing_if = "Option::is_none")]
    sum: Option<f64>,
    bucket_counts: Vec<Int>,
    explicit_bounds: &'static [f64],
}

impl OutHistogram {
    /// This data point and `other`, which has the same labels and bounds,
    /// as one: its buckets, count and sum added up. `None` when they are
    /// too large together.
    fn join(&self, other: &Self) -> Option<Self> {
        let sum = match (self.sum, other.sum) {
            (Some(one), Some(other)) => Some(plus(one, other)?),
            _ => None,
        };
        let buckets = self.bucket_counts.iter().zip(&other.bucket_counts);
        Some(Self {
            attributes: self.attributes.clone(),
            start_time_unix_nano: began(self.start_time_unix_nano, other.start_time_unix_nano),
            time_unix_nano: self.time_unix_nano.max(other.time_unix_nano),
            count: self.count.plus(other.count)?,
            sum,
            bucket_counts: buckets
                .map(|(one, other)| one.plus(*other))
                .collect::<Option<_>>()?,
            explicit_bounds: self.explicit_bounds,
        })
    }
}
