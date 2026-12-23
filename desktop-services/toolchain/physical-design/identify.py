"""Fit and evaluate a joint-angle predictor offline with two independent trials."""

import math
from numbers import Real

RIDGE = 1e-9


def _angles(name, values):
    if not isinstance(values, list) or len(values) < 3:
        raise ValueError(f"{name} needs at least three angles in a list")

    angles = []
    for index, value in enumerate(values):
        if isinstance(value, bool) or not isinstance(value, Real):
            raise ValueError(f"{name}[{index}] must be a real angle")
        try:
            angle = float(value)
        except OverflowError as exc:
            raise ValueError(f"{name}[{index}] exceeds float range") from exc
        if not math.isfinite(angle):
            raise ValueError(f"{name}[{index}] must be finite")
        angles.append(angle)
    return angles


def _fit(train):
    # Normalize only on training data. The common scale cancels at prediction.
    scale = max(map(abs, train)) or 1.0
    angles = [value / scale for value in train]
    lag1, lag2, target = angles[1:-1], angles[:-2], angles[2:]

    def dot(x, y):
        return math.fsum(a * b for a, b in zip(x, y))

    # Ridge makes the two-parameter system solvable even for static trials.
    penalty = RIDGE * len(target)
    a = dot(lag1, lag1) + penalty
    b = dot(lag1, lag2)
    c = dot(lag2, lag2) + penalty
    d = dot(lag1, target)
    e = dot(lag2, target)
    det = a * c - b * b
    return (d * c - e * b) / det, (e * a - d * b) / det


def identify(train: list, test: list) -> dict:
    """Use two separate, equally sampled, unwrapped angle traces in radians.

    Fit q[t] = lag1*q[t-1] + lag2*q[t-2] on train. All three predictors
    use observed test history and score the same targets, starting at t=2.
    """
    train = _angles("train", train)
    test = _angles("test", test)
    lag1, lag2 = _fit(train)
    samples = len(test) - 2

    def mae(predict):
        try:
            error = math.fsum(
                abs(test[t] - predict(test[t - 1], test[t - 2])) / samples
                for t in range(2, len(test))
            )
        except OverflowError as exc:
            raise ValueError("Prediction error exceeds float range") from exc
        if not math.isfinite(error):
            raise ValueError("Prediction error is not finite")
        return error

    return {
        "samples": samples,
        "train_samples": len(train) - 2,
        "parameters": {"lag1": lag1, "lag2": lag2, "ridge": RIDGE},
        "model_mae_rad": mae(lambda last, prev: lag1 * last + lag2 * prev),
        "hold_mae_rad": mae(lambda last, prev: last),
        "velocity_mae_rad": mae(lambda last, prev: last + (last - prev)),
    }
