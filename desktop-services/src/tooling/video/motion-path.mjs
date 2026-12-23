// Curves are measured in output pixels so identical progress covers identical distance.
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mix = (a, b, t) => a * (1 - t) + b * t;

export function between(a, b, t) {
  return { x: mix(a.x, b.x, t), y: mix(a.y, b.y, t) };
}

// libass uses signed outlines bounded by (2^28 - 1) in 26.6 fixed point.
export function coordinate(n) {
  if (!Number.isFinite(n) || Math.abs(n * 64) >= 2 ** 28) throw new Error('video_graphic_coordinate_out_of_range');
  return n;
}

function pixel(point, width, height) {
  return { x: coordinate(point.x * width), y: coordinate(point.y * height) };
}

function curvature(a, b, c) {
  return Math.hypot(a.x - 2 * b.x + c.x, a.y - 2 * b.y + c.y);
}

function cubic(a, b, c, d, t) {
  const middle = between(b, c, t);
  return between(between(between(a, b, t), middle, t), between(middle, between(c, d, t), t), t);
}

export function measurePath(vertices, width, height) {
  const points = [{ ...pixel(vertices[0], width, height), distance: 0 }];
  function append(point) {
    const previous = points.at(-1);
    const length = distance(previous, point);
    if (length) points.push({ ...point, distance: previous.distance + length });
  }

  for (const [i, vertex] of vertices.entries()) {
    if (Boolean(vertex.c1) !== Boolean(vertex.c2) || (!i && vertex.c1)) {
      throw new Error('video_graphic_cubic_requires_c1_c2_on_destination');
    }
    if (!i) continue;
    const end = pixel(vertex, width, height);
    if (vertex.c1) {
      const a = points.at(-1), b = pixel(vertex.c1, width, height), c = pixel(vertex.c2, width, height);
      // Linear approximation error ≤ max |P''| / (8 * samples²), target 1/4 px.
      const second = 6 * Math.max(curvature(a, b, c), curvature(b, c, end));
      const samples = Math.ceil(Math.sqrt(second / 2));
      for (let j = 1; j < samples; j++) append(cubic(a, b, c, end, j / samples));
    }
    append(end);
  }
  if (points.length === 1) throw new Error('video_graphic_empty_path');
  return points;
}

// Charts advance at the same sample time across all series, regardless of slope.
export function chartLines(layer, width, height) {
  const count = layer.series[0].values.length;
  let low = Infinity, high = -Infinity;
  for (const { values } of layer.series) {
    if (values.length !== count) throw new Error('video_graphic_chart_series_length_mismatch');
    for (const value of values) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
  }
  const min = layer.min ?? low, max = layer.max ?? high;
  if (min > low || max < high || (min === max && layer.min !== undefined && layer.max !== undefined)) {
    throw new Error('video_graphic_chart_range_must_cover_values');
  }
  // Normalizing first keeps ranges such as [-1e308, 1e308] finite.
  const magnitude = Math.max(Math.abs(min), Math.abs(max));
  function y(value) {
    return min === max ? height / 2 : height * ((max / magnitude - value / magnitude) / (max / magnitude - min / magnitude));
  }
  return layer.series.map(({ color, values }) => ({
    color: color ?? layer.color,
    points: values.map((value, i) => ({ x: width * (i / (count - 1)), y: y(value), distance: i })),
  }));
}

// Binary search lets a motion path be sampled independently in any frame order.
export function pointAt(points, progress) {
  const target = progress * points.at(-1).distance;
  let left = 0, right = points.length - 1;
  while (right > left + 1) {
    const mid = Math.floor((left + right) / 2);
    if (points[mid].distance < target) left = mid;
    else right = mid;
  }
  const a = points[left], b = points[right];
  const t = (target - a.distance) / (b.distance - a.distance);
  return { end: between(a, b, t), index: right };
}
