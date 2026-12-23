"""Passive planar two-link arm with uniform rods and distal point masses."""

from math import isfinite
from xml.etree import ElementTree as ET

from body_spec import GRAVITY, ROD_KG_M, ELBOW_KG, SHOULDER_RANGE, ELBOW_RANGE


def _add_link(parent, name, joint, limits, origin_m, length_m, distal_kg):
    rod_kg = ROD_KG_M * length_m
    if rod_kg == 0:
        raise ValueError(f"{name} mass underflows the representable range")
    mass = rod_kg + distal_kg
    center = length_m * (1 - 0.5 * rod_kg / mass)

    # Parallel-axis theorem for a rod plus one point mass at its distal end.
    transverse = rod_kg * length_m * length_m * (1 / 12 + 0.25 * (distal_kg / mass))
    # Keep the axial inertia positive without modifying in-plane motion.
    axial = transverse * 1e-6
    if not isfinite(transverse) or axial <= 0:
        raise ValueError(f"{name} inertia is outside the representable range")

    body = ET.SubElement(parent, "body", name=name, pos=f"{origin_m} 0 0")
    ET.SubElement(body, "joint", type="hinge", name=joint, axis="0 -1 0",
                  limited="true", range=" ".join(map(str, limits)))
    ET.SubElement(body, "inertial", mass=str(mass), pos=f"{center} 0 0",
                  diaginertia=f"{axial} {transverse} {transverse}")
    ET.SubElement(body, "geom", type="cylinder", size="0.006",
                  fromto=f"0 0 0 {length_m} 0 0", contype="0", conaffinity="0")
    return body


def arm_mjcf(upper_mm: float, forearm_mm: float, payload_g: float) -> str:
    """Return a gravity-only XZ model. Both links extend along +X at zero angles."""
    for name, value in (("upper_mm", upper_mm), ("forearm_mm", forearm_mm),
                        ("payload_g", payload_g)):
        if type(value) not in (int, float) or not isfinite(value):
            raise ValueError(f"{name} must be finite")

    upper_m = upper_mm / 1000
    forearm_m = forearm_mm / 1000
    if upper_m <= 0 or forearm_m <= 0:
        raise ValueError("Link lengths must be positive")
    if payload_g < 0:
        raise ValueError("Payload cannot be negative")

    root = ET.Element("mujoco", model="planar_arm")
    ET.SubElement(root, "compiler", angle="degree", inertiafromgeom="false")
    ET.SubElement(root, "option", gravity=f"0 0 {-GRAVITY}")
    world = ET.SubElement(root, "worldbody")
    upper = _add_link(world, "upper", "shoulder", SHOULDER_RANGE, 0, upper_m, ELBOW_KG)
    forearm = _add_link(upper, "forearm", "elbow", ELBOW_RANGE, upper_m, forearm_m,
                        payload_g / 1000)
    ET.SubElement(forearm, "site", name="tip", pos=f"{forearm_m} 0 0", size="0.008")
    ET.indent(root)
    return ET.tostring(root, encoding="unicode")
