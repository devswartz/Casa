/*
 * Imported FIRST by main.mjs, so the last-gasp handlers (src/crash.mjs) are in
 * place before any other module's top-level code runs: an ES module's imports
 * are evaluated in order, before the importing module's own body.
 */
import { installCrashHandlers } from './crash.mjs';

installCrashHandlers();
