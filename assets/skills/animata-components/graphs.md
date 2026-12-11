# Charts and dashboard widgets

Animata's graph components target compact visual summaries. For dense datasets, axes, zooming or analytical interaction, evaluate a chart library already appropriate to the application. [Graph scope](https://animata.design/docs/graphs)

| Intent | Starting point |
| --- | --- |
| Compare short labeled values | [Bar chart](https://animata.design/docs/graphs/bar-chart) |
| One percentage in a circular track | [Donut](https://animata.design/docs/graphs/donut-chart) |
| One value across a bounded range | [Gauge](https://animata.design/docs/graphs/gauge-chart) |
| Linear completion | [Progress](https://animata.design/docs/graphs/progress) |
| Ring treatment | [Ring](https://animata.design/docs/graphs/ring-chart) |

CLASP implementation checks:

1. Identify units, labels, bounds and missing values. A percentage, a count and a share of a total require different normalization. Use real data; label demonstration data explicitly if the user requested a prototype.
2. Validate finite inputs. For a bounded indicator derive fraction=(value-min)/(max-min), handle max<=min, then clamp the visual fraction to [0,1]. Preserve the actual value in its label. Do not clamp genuine comparison data silently or draw NaN dimensions.
3. Donut geometry uses a positive radius and circumference=2*pi*radius. Keep stroke width within the available size; a full-circle track can express completion through circumference*(1-fraction). A gauge covers its configured arc, not necessarily a full circle.
4. Size charts to their container, allowing labels and long/localized values to fit. Handle resize, zero-size mount and changing props. Remove observation and animation timers on unmount.
5. Expose names, units and values as readable text. Provide an accessible description or data alternative for meaningful graphs; use progress semantics only for progress. Decorative SVG can be hidden from assistive technology when adjacent text carries its meaning.
6. Exercise empty data, zero, completion, overflow, invalid bounds, resize and updates. Reduced motion should display the final data immediately; avoid an animation that leaves a zero-value graphic beside a completed label.

Official examples are starting points; these boundary checks are application requirements. Checked 2026-10-09.
