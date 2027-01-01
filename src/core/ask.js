'use strict';

// Every question of contexa init with answers to choose from. The recommended answer comes first, says that it is
// recommended and is taken by Enter alone; each answer has a line below it that says what it means.

const chalk = require('chalk');
const inquirer = require('inquirer');
const RawListPrompt = require('inquirer/lib/prompts/rawlist');
const { t } = require('./i18n');

const TYPE = 'choice';
const INDENT = '     ';

// Korean letters take two columns on a terminal.
const columns = text => [...text].reduce((sum, letter) => sum + (/[ᄀ-ᇿ⺀-꓏가-힣豈-﫿＀-｠]/.test(letter) ? 2 : 1), 0);

function wrap(text, width) {
  const lines = [''];
  for (const word of text.split(' ')) {
    const line = lines[lines.length - 1];
    if (line && columns(line) + 1 + columns(word) > width) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  return lines;
}

class ChoicePrompt extends RawListPrompt {
  render(error) {
    let message = this.getQuestion();
    if (this.status === 'answered') {
      message += chalk.cyan(this.opt.choices.getChoice(this.selected).short);
    } else {
      const width = Math.min(process.stdout.columns || 80, 100) - INDENT.length - 1;
      this.opt.choices.realChoices.forEach((choice, index) => {
        const [label, ...note] = choice.name.split('\n');
        const line = `  ${index + 1}) ${label}`;
        message += `\n${index === this.selected ? chalk.cyan(line) : line}`;
        for (const text of note.flatMap(part => wrap(part, width))) message += `\n${INDENT}${chalk.gray(text)}`;
      });
      message += `\n  ${t('ask.answer', this.rawDefault + 1)} ${this.rl.line}`;
    }
    this.screen.render(message, error ? `\n  ${chalk.red(error)}` : '');
  }

  onError() {
    this.render(t('ask.invalid', this.opt.choices.realLength));
  }
}

inquirer.registerPrompt(TYPE, ChoicePrompt);

// `choices`: [{ value, label, note }], the recommended one first, or the likeliest one where nothing can be `recommended`.
async function ask(name, message, choices, { recommended = true } = {}) {
  const answers = await inquirer.prompt([{
    type: TYPE,
    name,
    message,
    choices: choices.map(({ value, label, note }, index) => ({
      value,
      short: label,
      name: [index === 0 && recommended ? t('ask.recommended', label) : label, note].filter(Boolean).join('\n'),
    })),
  }]);
  return answers[name];
}

module.exports = { ask, columns, ChoicePrompt, TYPE };
