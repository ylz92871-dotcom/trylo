import { isCentralRuntimeMaterial } from "../../../../central/runtime/validation.js";
import type { CentralRuntimeMaterial } from "../../../../central/runtime/contracts.js";
import { canonicalJson, contentHashOf } from "../../../../control/hash.js";
import type { CentralLearningSourceContext } from "../../../../control/source-context.js";

/** The original frozen context remains on the stage. Only the provider's public
 * packet references identical material already present in its native request. */
export function methodResearchPromptContext(context: CentralLearningSourceContext | undefined, requestMaterials: readonly CentralRuntimeMaterial[]) {
  if (context === undefined) return null;
  if (context.ref !== `central-runtime-context:${contentHashOf(context.text)}`) return context;

  let decoded: unknown;
  try { decoded = JSON.parse(context.text); }
  catch { return context; }

  if (typeof decoded !== "object" || decoded === null || !("type" in decoded) || decoded.type !== "central_runtime_learning_signal"
    || !("schemaVersion" in decoded) || decoded.schemaVersion !== 1 || !("materials" in decoded)
    || !Array.isArray(decoded.materials) || !decoded.materials.every(isCentralRuntimeMaterial)
    || canonicalJson(decoded) !== context.text) return context;

  const known = new Map(requestMaterials.map((material, index) => [canonicalJson(material), index]));
  const materials = decoded.materials.map(material => {
    const index = known.get(canonicalJson(material));
    return index === undefined ? material : { $ref: `#/request/materials/${index}` };
  });

  return { ref: context.ref, value: { ...decoded, materials },
    ...(materials.some(material => "$ref" in material)
      ? { materialReferenceInstruction: "Resolve $ref within this packet, then cite the target material's ref." } : {}) };
}
