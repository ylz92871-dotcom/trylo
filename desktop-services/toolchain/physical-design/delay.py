"""Estimate time lag and gain using independent, uniformly sampled training trials."""
import math

from identify import identify


def delayed(ref, k, delay_ms, dt):
    """Both interpolation endpoints precede k. Never borrow the previous trial."""
    lag = round(4 * delay_ms / dt) / 4
    n = int(lag)
    frac = lag - n
    recent = ref[k - n]
    if not frac:
        return recent
    return recent + frac * (ref[k - n - 1] - recent)


def estimate(traces, dt, start):
    """Fit a single gain for each delay using only within-trial training windows."""
    if not any(max(ref) > min(ref) for ref, _ in traces):
        raise ValueError("insufficient training excitation")
    fits = []
    for tick in range(4, 4 * start + 1):
        delay_ms = tick * dt / 4
        xy = [(delayed(r, k, delay_ms, dt) - y[k-1], y[k] - y[k-1])
              for r, y in traces for k in range(start, len(y))]
        power = math.fsum(x*x for x, _ in xy)
        if not power:
            continue
        gain = min(1., max(0., math.fsum(x*y for x, y in xy) / power))
        mse = math.fsum((y - gain*x)**2 for x, y in xy) / len(xy)
        fits.append(dict(delay_ms=delay_ms, gain=gain, train_mse_rad2=mse))
    if not fits or fits[0]["delay_ms"] != dt:
        raise ValueError("insufficient training excitation")

    # Each AR(2) fit gets a distinct training-only partner. Never concatenate trials.
    ys = [y[start-2:] for _, y in traces]
    pairs = zip(ys, ys[1:] + ys[:1])
    params = [identify(a, b)["parameters"] for a, b in pairs]
    ar2 = {key: math.fsum(p[key] for p in params) / len(params) for key in ("lag1", "lag2")}
    best = min(fits, key=lambda fit: fit["train_mse_rad2"])
    return dict(fixed_delay=fits[0], calibrated=best, ar2=ar2,
                ar2_fits=params, delay_profile=fits)


def update(fit, ref, k, last, dt):
    return last + fit["gain"] * (delayed(ref, k, fit["delay_ms"], dt) - last)


def forecast(model, ref, y, k, dt):
    last, prev = y[k-1], y[k-2]
    ar = model["ar2"]
    preds = dict(hold=last, velocity=last + (last - prev), ar2=ar["lag1"] * last + ar["lag2"] * prev)
    for key in ("fixed_delay", "calibrated"):
        preds[key] = update(model[key], ref, k, last, dt)
    return preds
