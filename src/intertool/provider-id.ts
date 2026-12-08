/** The built-in terminal provider. The legacy id is only an input spelling. */
export const HERDR_CORE_PROVIDER_ID = "herdr-core";
const LEGACY_PROVIDER_ID = "hc-local";

export function canonicalProviderId(id: string | undefined): string | undefined {
  return id === LEGACY_PROVIDER_ID ? HERDR_CORE_PROVIDER_ID : id;
}
