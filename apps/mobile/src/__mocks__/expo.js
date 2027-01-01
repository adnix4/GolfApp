// Minimal expo package stub for test environments.
export const isRunningInExpoGo = () => false;
export const registerRootComponent = () => {};
export const requireNativeModule = () => new Proxy({}, { get: () => () => {} });
export const uuid = { v4: () => globalThis.crypto.randomUUID() };
export default {};
