"""Compare offered and requested QoS in a saved snapshot, without ROS discovery."""
from collections import defaultdict
from itertools import product

LEVELS = {
    "reliability": ("BEST_EFFORT", "RELIABLE"),
    "durability": ("VOLATILE", "TRANSIENT_LOCAL"),
    "liveliness": ("AUTOMATIC", "MANUAL_BY_TOPIC"),
}
DURATIONS = ("deadline_ns", "lease_duration_ns")


def _strength(policy, value):
    if policy in LEVELS:
        levels = LEVELS[policy]
        key = value.upper().replace(" ", "_") if isinstance(value, str) else None
        return levels.index(key) if key in levels else None
    if isinstance(value, str) and value.upper() in ("INFINITE", "DEFAULT"):
        return float("-inf")
    if type(value) is int and value >= 0:
        # A shorter offered deadline/lease is a stronger guarantee.
        return -value
    return None


def _pair(pub, sub):
    offer, request = pub["qos_profile"], sub["qos_profile"]
    unknown, incompatible = [], []
    policies = ["reliability", "durability"]
    for key in ("liveliness", *DURATIONS):
        if key in offer or key in request:
            policies.append(key)
    for key in policies:
        a, b = _strength(key, offer.get(key)), _strength(key, request.get(key))
        if a is None or b is None:
            unknown.append(key)
        elif a < b:
            incompatible.append(key)
    status = "incompatible" if incompatible else "unknown" if unknown else "compatible"
    return dict(topic=pub["topic"], topic_type=pub["topic_type"],
                publisher=pub["index"], subscription=sub["index"],
                checked=policies, incompatible=incompatible, unknown=unknown, status=status)


def inspect_graph(endpoints):
    if not isinstance(endpoints, list):
        raise ValueError("graph must contain an endpoints array")
    groups = defaultdict(lambda: {"PUBLISHER": [], "SUBSCRIPTION": []})
    known, invalid = [], []
    for index, raw in enumerate(endpoints):
        if (not isinstance(raw, dict)
                or not all(isinstance(raw.get(k), str) and raw[k].strip()
                           for k in ("topic", "topic_type", "endpoint_type"))
                or raw["endpoint_type"].upper() not in ("PUBLISHER", "SUBSCRIPTION")
                or not isinstance(raw.get("qos_profile", {}), dict)):
            invalid.append(index)
            continue
        role = raw["endpoint_type"].upper()
        qos = raw.get("qos_profile", {})
        endpoint = dict(index=index, topic=raw["topic"], topic_type=raw["topic_type"],
                        node_name=raw.get("node_name"), node_namespace=raw.get("node_namespace"),
                        endpoint_type=role, qos_profile={k: qos[k] for k in (*LEVELS, *DURATIONS) if k in qos})
        groups[(endpoint["topic"], endpoint["topic_type"])][role].append(endpoint)
        known.append(endpoint)

    pairs, unpaired = [], []
    for group in groups.values():
        pubs, subs = group["PUBLISHER"], group["SUBSCRIPTION"]
        if not pubs or not subs:
            unpaired.extend(ep["index"] for ep in pubs + subs)
        else:
            pairs.extend(_pair(pub, sub) for pub, sub in product(pubs, subs))
    return dict(endpoints=known, pairs=pairs, invalid=invalid, unpaired=unpaired)
