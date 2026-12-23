import { registerHooks } from 'node:module';

const sourceRoot = new URL('../src/', import.meta.url).href;
const version = Date.now();
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url.startsWith(sourceRoot)
      ? { ...resolved, url: `${resolved.url}?reload=${version}` }
      : resolved;
  },
});

let createOrcaWorkflowExtension;
try {
  ({ createOrcaWorkflowExtension } = await import('../src/pi/index.js'));
} finally {
  hooks.deregister();
}

export default createOrcaWorkflowExtension();
