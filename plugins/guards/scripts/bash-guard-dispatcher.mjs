#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateDeleteDiscipline } from './delete-discipline-guard.mjs';
import { evaluateFindRoot } from './find-root-guard.mjs';
import { evaluateGitDiscipline } from './git-discipline-guard.mjs';

export function dispatchBashGuards(payload, evaluators = [evaluateGitDiscipline, evaluateFindRoot, evaluateDeleteDiscipline]) {
  const messages = [];
  const errors = [];
  for (const evaluate of evaluators) {
    try {
      const message = evaluate(payload);
      if (message) messages.push(message);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { messages, errors };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    process.exit(0);
  }

  const { messages, errors } = dispatchBashGuards(payload);
  for (const detail of errors) process.stderr.write(`[guards] Bash guard failed open: ${detail}\n`);
  if (messages.length === 0) process.exit(0);
  process.stderr.write(`${messages.join('\n\n')}\n`);
  process.exit(2);
}