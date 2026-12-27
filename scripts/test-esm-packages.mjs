// The chat package and some of its dependencies ship ES modules only, while the
// test runner loads the project's TypeScript as CommonJS. When a package has no
// CommonJS entry, resolve its ES module entry instead.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
      const conditions = [...context.conditions.filter((name) => name !== 'require'), 'import'];
      return { ...next(specifier, { ...context, conditions }), format: 'module' };
    }
  },
});
