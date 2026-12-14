import { getPropertyDefinitionByName, type OneStreamPropertyDefinition, type OneStreamPropertyTargetLevel } from "./oneStreamPropertyDictionary";
import type { DimensionMemberRecord, DimensionRecord, DimensionRelationshipRecord, DimensionType } from "./types";

/**
 * Some OneStream "enums" are defined per application rather than by OneStream (FX rate types such
 * as BudgetAvgRate or ForecastEndRate). Values found in metadata that OneStream itself exported are
 * recorded on the dimension under this metadata key, keyed by dictionary propertyKey, so validation
 * and XML export accept them while still rejecting unrecognised values typed into a workbook.
 */
export const KNOWN_ENUM_VALUES_KEY = "knownEnumValues";

export type KnownEnumValues = Record<string, string[]>;

function normalizeEnumValue(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function knownEnumValuesOf(dimension: Pick<DimensionRecord, "metadata"> | undefined): KnownEnumValues {
  const raw = (dimension?.metadata as Record<string, unknown> | undefined)?.[KNOWN_ENUM_VALUES_KEY];
  if (!raw || typeof raw !== "object") return {};
  const result: KnownEnumValues = {};
  for (const [key, values] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(values)) result[key] = values.filter((value): value is string => typeof value === "string" && value.trim() !== "");
  }
  return result;
}

/** Whether a value is acceptable for an enum property, including application-defined values. */
export function isAllowedEnumValue(definition: OneStreamPropertyDefinition, value: string, known: KnownEnumValues = {}): boolean {
  const normalized = normalizeEnumValue(value);
  if ((definition.enumValues ?? []).some((candidate) => normalizeEnumValue(candidate) === normalized)) return true;
  if (!definition.applicationDefinedEnum) return false;
  return (known[definition.propertyKey] ?? []).some((candidate) => normalizeEnumValue(candidate) === normalized);
}

/** Collects the application-defined enum values used by the given members and relationships. */
export function collectApplicationEnumValues(
  dimensionType: DimensionType,
  members: Pick<DimensionMemberRecord, "properties">[],
  relationships: Pick<DimensionRelationshipRecord, "properties">[] = []
): KnownEnumValues {
  const found = new Map<string, Set<string>>();
  const visit = (targetLevel: OneStreamPropertyTargetLevel, properties: Record<string, unknown>) => {
    for (const [fieldName, value] of Object.entries(properties)) {
      if (typeof value !== "string" || !value.trim()) continue;
      const definition = getPropertyDefinitionByName(dimensionType, targetLevel, fieldName);
      if (!definition?.applicationDefinedEnum) continue;
      const set = found.get(definition.propertyKey) ?? new Set<string>();
      set.add(value.trim());
      found.set(definition.propertyKey, set);
    }
  };
  for (const member of members) visit("member", member.properties ?? {});
  for (const relationship of relationships) visit("relationship", relationship.properties ?? {});
  return Object.fromEntries([...found].map(([key, values]) => [key, [...values].sort()]));
}
