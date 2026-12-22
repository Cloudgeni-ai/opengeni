import type { PresentationChart, PresentationPosition } from "@opengeni/artifact-tool/reference";
import type { OpenGeniText } from "../../../messages/runtime";
import { drawText, resolveColor } from "./draw-basics";

export function drawChart(
  t: OpenGeniText,
  context: CanvasRenderingContext2D,
  chart: PresentationChart,
  position: PresentationPosition,
): void {
  context.save();
  context.fillStyle = "#ffffff";
  context.strokeStyle = "#e2e8f0";
  context.lineWidth = 1;
  context.fillRect(position.left, position.top, position.width, position.height);
  context.strokeRect(position.left, position.top, position.width, position.height);
  if (chart.title) {
    drawText(
      t,
      context,
      chart.title,
      { fontSize: 18, bold: true, alignment: "center" },
      {
        left: position.left + 16,
        top: position.top + 8,
        width: Math.max(1, position.width - 32),
        height: 28,
      },
    );
  }
  const plot = {
    left: position.left + 36,
    top: position.top + (chart.title ? 46 : 20),
    width: Math.max(1, position.width - 56),
    height: Math.max(1, position.height - (chart.title ? 72 : 48)),
  };
  const values = chart.series.items.flatMap((series) => series.values).filter(Number.isFinite);
  const minValue = Math.min(0, chart.yAxis?.min ?? Math.min(...values, 0));
  const maxValue = Math.max(1, chart.yAxis?.max ?? Math.max(...values, 1));
  const valueRange = Math.max(Number.EPSILON, maxValue - minValue);
  const yForValue = (value: number) =>
    plot.top + plot.height - ((value - minValue) / valueRange) * plot.height;
  const palette = ["#2563eb", "#0f766e", "#f59e0b", "#dc2626", "#7c3aed"];
  if (chart.type === "pie" || chart.type === "doughnut") {
    const series = chart.series.items[0];
    const slices = series?.values.map((value) => Math.max(0, value)) ?? [];
    const total = slices.reduce((sum, value) => sum + value, 0);
    let angle = -Math.PI / 2;
    const radius = Math.min(plot.width, plot.height) * 0.42;
    const cx = plot.left + plot.width / 2;
    const cy = plot.top + plot.height / 2;
    slices.forEach((value, index) => {
      const next = angle + (total > 0 ? (value / total) * Math.PI * 2 : 0);
      context.beginPath();
      context.moveTo(cx, cy);
      context.arc(cx, cy, radius, angle, next);
      context.closePath();
      context.fillStyle = palette[index % palette.length] ?? "#2563eb";
      context.fill();
      angle = next;
    });
    if (chart.type === "doughnut") {
      context.beginPath();
      context.arc(cx, cy, radius * 0.55, 0, Math.PI * 2);
      context.fillStyle = "#ffffff";
      context.fill();
    }
  } else if (chart.type === "line" || chart.type === "area") {
    drawChartAxes(context, chart, plot, yForValue(0));
    chart.series.items.forEach((series, seriesIndex) => {
      if (series.values.length === 0) return;
      const points = series.values.map((value, index) => ({
        x: plot.left + (index / Math.max(1, series.values.length - 1)) * plot.width,
        y: yForValue(value),
      }));
      const color = resolveColor(
        series.line?.fill ?? series.fill ?? palette[seriesIndex % palette.length] ?? "#2563eb",
      );
      if (chart.type === "area") {
        context.beginPath();
        context.moveTo(points[0]?.x ?? plot.left, yForValue(0));
        for (const point of points) context.lineTo(point.x, point.y);
        context.lineTo(points.at(-1)?.x ?? plot.left + plot.width, yForValue(0));
        context.closePath();
        context.globalAlpha = 0.22;
        context.fillStyle = color;
        context.fill();
        context.globalAlpha = 1;
      }
      context.beginPath();
      points.forEach((point, index) => {
        if (index === 0) context.moveTo(point.x, point.y);
        else context.lineTo(point.x, point.y);
      });
      context.strokeStyle = color;
      context.lineWidth = series.line?.width ?? 3;
      context.stroke();
      for (const point of points) {
        context.beginPath();
        context.arc(point.x, point.y, 3, 0, Math.PI * 2);
        context.fillStyle = color;
        context.fill();
      }
    });
  } else if (chart.type === "scatter" || chart.type === "bubble") {
    drawChartAxes(context, chart, plot, yForValue(0));
    const xValues = chart.series.items.flatMap((series) =>
      series.values.map((_value, index) => series.xValues[index] ?? index),
    );
    const minX = chart.xAxis?.min ?? Math.min(...xValues, 0);
    const maxX = chart.xAxis?.max ?? Math.max(...xValues, 1);
    const xRange = Math.max(Number.EPSILON, maxX - minX);
    chart.series.items.forEach((series, seriesIndex) => {
      context.fillStyle = resolveColor(
        series.fill ?? palette[seriesIndex % palette.length] ?? "#2563eb",
      );
      series.values.forEach((value, index) => {
        const xValue = series.xValues[index] ?? index;
        const x = plot.left + ((xValue - minX) / xRange) * plot.width;
        const radius =
          chart.type === "bubble"
            ? Math.max(3, Math.sqrt(Math.max(0, series.bubbleSizes[index] ?? 9)))
            : 4;
        context.beginPath();
        context.arc(x, yForValue(value), radius, 0, Math.PI * 2);
        context.fill();
      });
    });
  } else if (chart.type === "radar") {
    drawRadarChart(context, chart, plot, palette);
  } else {
    drawChartAxes(context, chart, plot, yForValue(0));
    const count = Math.max(1, ...chart.series.items.map((series) => series.values.length));
    const groupWidth = plot.width / count;
    const barWidth = (groupWidth * 0.72) / Math.max(1, chart.series.items.length);
    const baseline = yForValue(0);
    chart.series.items.forEach((series, seriesIndex) => {
      series.values.forEach((value, valueIndex) => {
        const valueY = yForValue(value);
        const height = Math.abs(baseline - valueY);
        context.fillStyle = resolveColor(
          series.fill ?? palette[seriesIndex % palette.length] ?? "#2563eb",
        );
        const left =
          plot.left + valueIndex * groupWidth + groupWidth * 0.14 + seriesIndex * barWidth;
        context.fillRect(left, Math.min(baseline, valueY), Math.max(1, barWidth), height);
        if (chart.dataLabels?.showValue) {
          drawText(
            t,
            context,
            String(value),
            { fontSize: 11, alignment: "center" },
            {
              left,
              top: Math.max(plot.top, Math.min(baseline, valueY) - 14),
              width: Math.max(1, barWidth),
              height: 14,
            },
          );
        }
      });
    });
  }
  context.restore();
}

function drawChartAxes(
  context: CanvasRenderingContext2D,
  chart: PresentationChart,
  plot: PresentationPosition,
  baseline: number,
): void {
  context.save();
  context.strokeStyle = "#94a3b8";
  context.lineWidth = 1;
  if (chart.xAxis?.visible !== false) {
    context.beginPath();
    context.moveTo(plot.left, Math.max(plot.top, Math.min(plot.top + plot.height, baseline)));
    context.lineTo(
      plot.left + plot.width,
      Math.max(plot.top, Math.min(plot.top + plot.height, baseline)),
    );
    context.stroke();
  }
  if (chart.yAxis?.visible !== false) {
    context.beginPath();
    context.moveTo(plot.left, plot.top);
    context.lineTo(plot.left, plot.top + plot.height);
    context.stroke();
  }
  context.restore();
}

function drawRadarChart(
  context: CanvasRenderingContext2D,
  chart: PresentationChart,
  plot: PresentationPosition,
  palette: readonly string[],
): void {
  const count = Math.max(3, ...chart.series.items.map((series) => series.values.length));
  const maximum = Math.max(
    1,
    ...chart.series.items.flatMap((series) => series.values.map((value) => Math.max(0, value))),
  );
  const centerX = plot.left + plot.width / 2;
  const centerY = plot.top + plot.height / 2;
  const radius = Math.min(plot.width, plot.height) * 0.42;
  const point = (index: number, value: number) => {
    const angle = -Math.PI / 2 + (index / count) * Math.PI * 2;
    const scaled = (Math.max(0, value) / maximum) * radius;
    return { x: centerX + Math.cos(angle) * scaled, y: centerY + Math.sin(angle) * scaled };
  };
  context.save();
  context.strokeStyle = "#cbd5e1";
  for (let ring = 1; ring <= 4; ring += 1) {
    context.beginPath();
    for (let index = 0; index < count; index += 1) {
      const next = point(index, (maximum * ring) / 4);
      if (index === 0) context.moveTo(next.x, next.y);
      else context.lineTo(next.x, next.y);
    }
    context.closePath();
    context.stroke();
  }
  chart.series.items.forEach((series, seriesIndex) => {
    const color = resolveColor(series.fill ?? palette[seriesIndex % palette.length] ?? "#2563eb");
    context.beginPath();
    for (let index = 0; index < count; index += 1) {
      const next = point(index, series.values[index] ?? 0);
      if (index === 0) context.moveTo(next.x, next.y);
      else context.lineTo(next.x, next.y);
    }
    context.closePath();
    context.globalAlpha = 0.18;
    context.fillStyle = color;
    context.fill();
    context.globalAlpha = 1;
    context.strokeStyle = color;
    context.lineWidth = series.line?.width ?? 2;
    context.stroke();
  });
  context.restore();
}
