'use strict';

// An edition of the Contexa model on its way onto this computer, as `contexa init` gets it: from its own question about the
// model, or from `contexa model install`. place() is called once everything was checked and agreed to, before the model server
// starts; undo() puts back what was there when a later step fails.

const chalk = require('chalk');
const ora = require('ora');
const { t } = require('./i18n');
const { DEDICATED_MODEL } = require('./injector/config');
const local = require('./local-infra');
const store = require('./model-store');
const { starter } = require('../../release-manifest.json');

// Whether the first of two released versions is the older one.
function olderThan(version, other) {
  const numbers = value => String(value).split('.').map(part => parseInt(part, 10) || 0);
  const [left, right] = [numbers(version), numbers(other)];
  const at = [0, 1, 2].find(index => (left[index] || 0) !== (right[index] || 0));
  return at !== undefined && (left[at] || 0) < (right[at] || 0);
}

// An edition can need a Contexa that knows how to use it: an older one would hand the requests of agents to the model for people and say
// nothing. A starter that is in the build file already stays at its version, so that version counts and not the one contexa would add.
function refuseOlderContexa({ minimumContexa }, { hasContexta, contextaVersion }) {
  if (!minimumContexa || !hasContexta) return;
  const version = String(contextaVersion || '');
  if (!/^\d+\.\d+/.test(version)) {
    console.log(chalk.yellow(`  ! ${t('models.install.versionUnread', minimumContexa, starter.artifactId)}`));
  } else if (olderThan(version, minimumContexa)) {
    throw store.modelError('MODEL_NEEDS_NEWER_CONTEXA', 'models.error.projectOlder', minimumContexa, version, starter.artifactId, starter.version);
  }
}

async function modelToInstall(source, bundle = null) {
  const before = await store.modelState();
  const server = (await local.loadState()).vllm || null;
  const wasThere = Boolean(await store.readEdition(source.edition));
  let placed = false;
  let serverChanged = false;
  const model = {
    edition: source.edition,
    form: source.form,
    dir: store.editionDir(source.edition),
    from: source.origin.path || source.origin.repository,
    rewritten: wasThere && !await store.isPlaced(source),
    bundle,
    minimumContexa: source.minimumContexa || null,
    async place(serverPlan) {
      const spinner = ora({ text: t('models.step.placing'), discardStdin: false }).start();
      try {
        const record = await store.placeEdition(source);
        Object.assign(model, { rank: record.rank, files: record.files, agents: record.agents });
        placed = true;
        await store.setModelState({
          current: source.edition, previous: source.edition === before.current ? before.previous : before.current,
        });
      } catch (error) {
        spinner.fail(t('models.step.placeFailed'));
        throw error;
      }
      spinner.succeed(t('models.step.placed', source.edition));
      serverChanged = Boolean(serverPlan && serverPlan.action !== 'reuse');
    },
    async undo() {
      if (placed) await undoInstall({ before, server: serverChanged ? server : undefined, edition: wasThere ? null : source.edition });
    },
  };
  return model;
}

// The edition that was in use is in use again, and the new one is not kept. `server` is what the model server was before
// (null: there was none), or undefined when it was not touched. A step that fails here is told, not thrown: the reason the
// installation failed is what the caller reports.
async function undoInstall({ before, server, edition }) {
  try {
    await store.setModelState(before);
    if (server !== undefined) await local.restoreVllm(server);
    const kept = await store.readEdition(before.current);
    if (kept && kept.form === store.GGUF) {
      await local.runModelFile(local.ollamaUrlOf(await local.loadState()), DEDICATED_MODEL, kept).catch(() => {});
    }
    if (edition) await store.removeEdition(edition);
    console.log(chalk.yellow(`  ! ${before.current ? t('models.undo.kept', before.current) : t('models.undo.none')}`));
  } catch (error) {
    console.log(chalk.red(`  x ${t('models.undo.failed', error.message)}`));
  }
}

module.exports = { modelToInstall, olderThan, refuseOlderContexa };
