# Contexa CLI

Adds [Contexa](https://docs.ctxa.ai/) 0.6.0 to a Spring Boot 4 application and gets it running.

Start in an empty folder:

```bash
mkdir contexa-demo
cd contexa-demo
contexa init
```

`contexa init` asks one thing at a time, with the recommended answer first, so Enter takes it:

1. **Where should Contexa be set up?** A new sample application (recommended) is the quickest way to run Contexa
   and see its decisions. A project of your own is recommended once you know what Contexa does.
2. **Who handles sign-in and authorization?** FULL: Contexa handles all of it. SANDBOX: the application keeps its
   own, and Contexa makes the AI decisions. See [Security mode](#security-mode).
3. **Where should the AI model run?** On this computer, or at a hosted service (OpenAI or Anthropic, with an API
   key). The one this computer can run is recommended.
4. **Start the installation?** After a summary of what will be done. "Show the details" lists every file and service.
5. **Start the application now?**

## Your first decision

The sample application is a small document site. When it is running:

1. Open http://localhost:8080 and sign in as `developer` (password `1111`).
2. Open the documents one by one. Contexa decides on each request.
3. Choose "See the decision in the console" and sign in as `admin` (password `1111`).
4. Read the result and the reason for the documents you opened.

In a project of your own, run `contexa init` in its folder. Two annotations make the decisions start:

- `@EnableAISecurity` on the application class: `contexa init` adds it.
- `@Protectable` on a method: you add it, above each method Contexa should decide on.

```java
import io.contexa.contexacommon.annotation.Protectable;

@Protectable
public Order findOrder(Long id) { ... }
```

Then start the application, sign in, and use the page that calls the method: a decision is made when a request
arrives, not before. Read it in the admin console at `/contexa/admin/zero-trust/decisions`. `contexa init` shows
these steps with the address, the account and the mail inbox of your project.

---

## Install the CLI

Linux / macOS:

```bash
curl -fsSL https://install.ctxa.ai | sh
```

Windows (PowerShell):

```powershell
irm https://install.ctxa.ai/install.ps1 | iex
```

Both commands install the latest version, so there is no version to look up. Run the same command again to update.
`contexa --version` prints the installed version, and the [list of releases](https://github.com/contexa-security/contexa-cli/releases)
has the latest one at the top. To install another version, see
[Versions](https://github.com/contexa-security/install-ctxa#versions).

The installer verifies the signed release and its checksum before it replaces anything. Prebuilt
binaries exist for Linux x64, macOS Apple Silicon and Windows x64.

## Requirements

| What | Why |
|---|---|
| Java 17 or newer | Spring Boot 4 and Contexa |
| A Spring Boot **4.x** application | Contexa 0.6.0 does not start on Spring Boot 3 and older, and does not support Spring Boot 5 yet. `contexa init` stops before changing anything if it finds another major version |
| Docker (Docker Desktop on Windows/macOS) | Runs the local PostgreSQL with pgvector. Not needed with `--db-url` |
| An OpenAI / Anthropic API key, or a graphics card | The AI model that decides. It runs on this computer only with an NVIDIA graphics card of 8 GB or more, or on a Mac with Apple Silicon and 16 GB; on a processor one decision takes tens of seconds |

No project yet? Run `contexa init` in an empty folder: it creates a small Spring Boot 4.2
application with a sign-in page, document pages and sample accounts. In a folder that has a project, the same
answer creates it in a folder next to that project.

---

## What `contexa init` does

In your project:

- Adds `ai.ctxa:spring-boot-starter-contexa:0.6.0`, `spring-boot-starter-security`, the Spring AI 2.1.0 BOM, the
  model starter and the PgVector starter to the build file (Maven, Gradle Groovy or Kotlin DSL, also
  inside multi-module builds). The Contexa starter alone changes nothing in an application:
  `@EnableAISecurity` is the decision to apply security, and Spring Security is what applies it.
- Adds `@EnableAISecurity` to the `@SpringBootApplication` class, after showing the security mode
  and what it means (see [Security mode](#security-mode)):
  - SANDBOX → `@EnableAISecurity` (Contexa is kept apart from your
    application, whose sign-in, authorization and security settings stay as they are; if your
    `SecurityFilterChain` signs in with Spring Boot's default user, which the starter would turn
    off, that user `user` is kept with a password made once and kept in
    `~/.contexa/credentials.properties`);
  - FULL → `@EnableAISecurity(mode = SecurityMode.FULL)` (Contexa is your application's
    main security: sign-in, authorization and security settings);
  - without `--mode`, `contexa init` asks. It recommends SANDBOX to an application that has a sign-in and FULL to
    one that has none. A script (`--yes`) gets SANDBOX, and FULL for the sample application;
  - an `@EnableAISecurity` already in your application is left as it is, with its mode.
- Writes Contexa's settings to `src/main/resources/config/application.yml`. Spring Boot reads that
  file by itself, so your own `application.yml` / `application.properties` stay unchanged. Keys you
  already set yourself are never written there.

On this computer (shared by all your projects):

- A PostgreSQL with pgvector in Docker (`contexa-local-postgres`, on a free port such as 55432),
  with a database of its own for each project.
- Ollama, for the model that decides and for the embeddings: the one already running on your
  computer, or one started in Docker, with the graphics card when the model that decides runs in it.
  The models are downloaded once. With `--provider openai` there is none; with `--provider anthropic`
  it only makes the embeddings, which needs no graphics card.
- A local mail inbox (Mailpit) that receives Contexa's one-time codes (the second sign-in step of
  the admin console in both modes and of Contexa's sign-in with FULL, the additional verification of
  a CHALLENGE with SANDBOX), so they work without a mail server.
- A password for the admin-console account `admin`, kept in `~/.contexa/credentials.properties`
  (outside the project) and shown at the end. Contexa creates the account when the application
  first starts. With SANDBOX, this is Contexa's own administrator for the console, apart from your
  application's accounts. The sample application uses the sample accounts (`admin` / `1111`).

Contexa starts in **SHADOW** mode: it analyses and records requests but blocks nothing yet. Change
`contexa.security.zerotrust.mode` to `ENFORCE` (or switch it in the admin console) once you have
reviewed its decisions.

Running `contexa init` again is safe; it checks what is in place and adds only what is missing.

### Security mode

`contexa init` asks for the security mode and says what each one means. Both modes run
every feature of Contexa; they differ in what Contexa's security settings do to your application:

| | SANDBOX | FULL |
|---|---|---|
| Recommended to | an application that has a sign-in | an application without one, such as the sample application |
| Chosen by a script (`--yes`) | when no option is given | with `--mode full`, or for the sample application |
| Sign-in, sessions, cookies, security settings | your application, as now (Contexa does not change them; it reads who signed in and decides) | Contexa (sign-in page, passkey, one-time code) |
| Risk decisions and their enforcement on every path (block screen, additional verification, agent gate) | Contexa | Contexa, the same |
| Contexa console `/contexa/admin` | Contexa's own administrator account, apart from your users: the password, then a code by mail or a passkey | Contexa's administrator account, on Contexa's sign-in page: the password, then a code by mail or a passkey (the sample application takes the password alone) |

With SANDBOX, a CHALLENGE sends the user to Contexa's additional verification (`/contexa/step-up`:
a passkey, or a one-time code by mail); your application's sign-in and session stay as they were.
An application with neither a `SecurityFilterChain` nor users of its own gets Contexa's isolation
chain, which lets every request through, so its access stays as it is (one that relied on Spring
Boot's default security and its `user` no longer asks for that sign-in: declare a chain to keep it);
one with users of its own
but no chain keeps Spring Boot's default security, which asks every request to sign in, and Contexa
warns about it at the start.
An application that signs its users in without Spring Security tells Contexa who signed in with one
`ContexaSubjectResolver` bean, or puts a `ContexaSubject` in the request attribute `ctxa.subject`
from its own filter.

With FULL, Contexa's main chain takes every request. An application chain narrowed to its own paths
with `http.securityMatcher(...)` takes those paths first and runs alongside; an application chain
that takes every request cannot run with it, and the application does not start. The CLI says so
before it changes anything.

The CLI writes no authentication ownership (`contexa.bridge.ownership`). Left out, it follows the
mode (SANDBOX → `HOST_OWNED`, FULL → `CONTEXA_OWNED`); it only settles whose component the
application gets where your application and Contexa bring one of the same kind (a
`UserDetailsService`, a `JwtDecoder`), and it turns no feature off.

### Options

Everything is asked interactively; options are for scripts and CI.

| Option | Meaning |
|---|---|
| `--provider <ollama\|openai\|anthropic\|dedicated\|hybrid>` | AI model provider. Without this option a script gets the model the project was set up with, else `dedicated` where the Contexa model is installed (or `--llm-url` names its server), else `ollama` on a computer with a graphics card for it, and is asked to name another one on a computer without. What Contexa reads about a request to decide on it is sent to OpenAI or Anthropic when you choose one of them. `dedicated` is [the Contexa model on your own computer](#the-contexa-model-on-your-own-computer); `hybrid` adds a cloud model for the second look |
| `--llm-url <url>` | A Contexa model server you already run (`http://host:18100`); this computer then needs no graphics card |
| `--mode <sandbox\|full>` | Security mode: `sandbox` (the application handles sign-in and authorization) or `full` (Contexa handles all of it). Asked during the setup when left out; with `--yes` it is `sandbox`, and `full` for the sample application |
| `--ownership <host\|contexa>` | Former name of `--mode`, still accepted: `host` = `sandbox`, `contexa` = `full`. Given together with `--mode`, the two must agree |
| `--yes` | Do not ask; use the defaults |
| `--dir <path>` | Project folder (default: current folder) |
| `--db-url <jdbc-url>` | Use your own PostgreSQL (with pgvector) instead of the local one; the password comes from `CONTEXA_DB_PASSWORD` |
| `--db-username <name>` | User for `--db-url` (default `contexa`) |
| `--lang <en\|ko>` | Language of the CLI. Without it the CLI uses `CONTEXA_LANG`, then `LC_ALL` / `LANG`, then the language of the computer (a Korean Windows gets Korean), then English. There is no question about it during the setup |

API keys for OpenAI and Anthropic come from `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`, or are asked
for and kept in `~/.contexa/credentials.properties` — never in your project.

---

## The Contexa model on your own computer

`contexa model` runs the model that makes Contexa's decisions on your own graphics card instead of
calling an outside service. A project set up with `contexa init --provider hybrid` still asks a cloud
model for the second look, and only for that. The model is a LoRA adapter for `Qwen/Qwen3-4B-Instruct-2507`, served by vLLM in
Docker. A graphics card of 8 GB runs it merged into that model and made 4 bits beforehand.

The model is published as [contexa/contexa-community-4b](https://huggingface.co/contexa/contexa-community-4b). Its page says how it
was measured and where it is weak. It is free of charge for the internal business operations of you and your company, under the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0), and is made for the Contexa version this command adds.

```bash
cd your-spring-boot-project
contexa model install   # downloads, checks and starts everything, and sets this project up with it
contexa model verify    # checks the files, the server, this project's settings and one request
```

No project yet, or no Contexa in it? `contexa init` is enough: where this computer can run the model, its question about the AI model
offers it first, and choosing it downloads and installs the published edition in the same run. `contexa model install` does the same
for a project that is there already, and also takes a newer edition, the one that is given on request, or one from a folder or a bundle.

The model is **generative AI**: a decision and the reason beside it are made by an AI model and can be wrong.

There are two editions:

- **Contexa Community 4B** is for everybody and is what the commands install on their own.
- **Contexa Enterprise 4B** has one adapter for the requests of people and another for those of AI agents. It is free and given on
  request to those who tried Contexa on their own application and sent us the result
  (see [Trying Contexa on your own application](#trying-contexa-on-your-own-application)). When you were let in:

  ```bash
  hf auth login                                  # the Hugging Face account that was let in; or a token of it in HF_TOKEN
  contexa model install --edition enterprise
  ```

  Which repository, which commit and which bytes that is, is written in this program and nowhere else, so no mail can bring
  another model under this name. `hf` is the [command of Hugging Face](https://huggingface.co/docs/huggingface_hub/guides/cli). The edition stays in your organization: `contexa model publish` does not upload it.

| It needs | |
|---|---|
| Graphics card | NVIDIA with 8 GB of memory or more, and its driver |
| Docker | with Compose version 2, able to use the graphics card (Docker Desktop on Windows brings this; on Linux it is the NVIDIA Container Toolkit) |
| Memory for Docker | 12 GB |
| Free disk space | 36 GB, of which 26 GB are the image of the model server |

A computer without such a card is not set up to run the model: on a processor one decision takes tens of seconds, too slow for a
request that waits for it. Use a commercial model there (`contexa init --provider openai` or `--provider anthropic`), or the
Contexa model server of another computer (`contexa init --provider dedicated --llm-url http://host:18100`).

If something is missing, `contexa model install` names it and changes nothing. Every model file is
compared with its sha256 before it is used. If a step fails, the edition that was in use before is in
use again.

Models from the internet can carry code: files in Python's pickle format (`.bin`, `.pt`, `.pkl`) run it when they are read, also
under another name. So a model is installed from a commit, never from a branch, and only `safetensors`, GGUF and text files are taken.
A `safetensors` file has to be one inside as well. The checksum is made of the very file that is kept, the server gets the folder
read-only, reads no other format, and takes no other model while it runs. If a file is changed on this computer later,
`contexa model verify` names it.

If Contexa finds a serious fault in an edition, it takes the edition back: the next version of `contexa` does not install it any more
and does not go back to it, and `contexa model verify` and `contexa model status` say why.

`contexa model verify` shows that the model answers and in what form, not how good its decisions are.
Watch your own application in SHADOW, where decisions are recorded and nobody is stopped, before you
turn ENFORCE on. `contexa model status` shows which of the two the project's files set.

| Command | What it does |
|---|---|
| `contexa model install --adapter <folder>` | Installs a model you have on this computer: an adapter (`adapter_config.json`, `adapter_model.safetensors`), for a graphics card of 8 GB a merged model in 4 bits, or for a Mac a folder with a GGUF file. An adapter can have a second one beside it in `agents/`, which decides on the requests of AI agents; a graphics card of 8 GB then needs the base model made 4 bits in `base/` as well. The speed on a Mac has not been measured |
| `contexa model install --edition enterprise` | Installs the edition that is given on request. The token comes from `HF_TOKEN` or from your Hugging Face sign-in on this computer, goes to Hugging Face only and is not stored |
| `contexa model status` | Shows the edition in use, the previous one, the server and the Zero Trust mode; changes nothing |
| `contexa model rollback` | Puts the previous edition back in use |
| `contexa model bundle --out <folder>` | Puts everything the installation needs into a new or empty folder |
| `contexa model publish --repo <owner/name> --card <file>` | Uploads the model with its model card to your Hugging Face repository; the token comes from `HF_TOKEN` or from your Hugging Face sign-in on this computer |

### Without the internet

1. On a computer with the internet and a graphics card like the other one, install the model and run
   `contexa model bundle --out <folder>`. Write down the sha256 it prints.
2. Copy the folder and the `contexa` program to the computer without the internet. Docker and the
   driver of the graphics card have to be there already.
3. In the project folder there, run `contexa model install --offline <folder>`. It prints the same
   sha256; compare the two.

The bundle does not hold the Java libraries: the project's build gets them from a repository of your
company.

---

## Trying Contexa on your own application

`contexa poc` takes you through a trial of two weeks or more in SHADOW mode, in which Contexa records what it would
have decided and stops nobody. At the end you have a page with the result, and a file you can send to us if you like.

```bash
contexa poc start    # looks whether the project is ready, shows what the file will hold, and begins
contexa poc status   # how far the trial is, and the one thing to do next
contexa poc check    # a request that should be stopped, made by you with a test account
contexa poc report   # the page for you and the file to send
```

- **What you do:** say of 35 decisions in the console whether they were right (Contexa picks some every day), and make
  12 checks with test accounts. `contexa poc status` always names the next step.
- **What the file holds:** how often circumstances came together ("from outside", "not assigned"), only those at least
  three people share; the circumstances of decisions you marked as wrong, each of which you agree to; counts; and the
  version of Contexa and of its model. Every word in it comes from [one list](src/core/poc/situation.js) in the source of
  this command.
- **What it never holds:** names, accounts, addresses, times, documents, the text of a request, your notes, or the
  answers of another company's model.
- **The command sends nothing.** You read the file and mail it, or you do not. A person looks at every mail, usually within
  two days, and answers with a participation number for the edition that is given on request, or with what is missing.
  What is kept of your mail, and for how long, is [here](https://ctxa.ai/trust#participants).
- **Afterwards:** the file ends the period it is about. `contexa poc start --again` begins the next one, in SHADOW or, now
  that you know Contexa, in the mode your application runs in. Who sends a new file every three months gets new editions first.

It only reads Contexa's own tables, through the `psql` in Docker, also when the database is your own (`--db-url`). The
one thing it adds to the project is a setting in the file `contexa init` wrote, and `contexa reset` takes it away.

---

## Other commands

```bash
contexa doctor   # checks everything Contexa needs and tells how to fix what is missing
contexa reset    # removes Contexa from the project again
```

`contexa reset` restores exactly the files `contexa init` changed, from the backups it took.
Changes you made afterwards are kept; where they overlap with Contexa's changes the file is left
as it is and reported. The local services stay for your other projects; when no project uses them
any more, `contexa reset` offers to remove them (or use `contexa reset --services`).

---

## Troubleshooting

| You see | Do this |
|---|---|
| `contexa: command not found` right after installing | Run the `export PATH=...` line the installer printed, or open a new terminal |
| `SPRING_BOOT_TOO_OLD` | Contexa needs Spring Boot 4.x. Change the version to 4.x, or start from `contexa init` in an empty folder |
| `SPRING_BOOT_UNSUPPORTED` | Contexa does not support Spring Boot 5 and newer yet. Use Spring Boot 4.x |
| `NO_APPLICATION` / `CONTEXA_SOURCE` | The build has Spring Boot modules but none of them is an application: they are libraries (bootJar turned off) or have no class with `@SpringBootApplication`, or the folder is the source code of Contexa itself. In a terminal `contexa init` offers to create the sample application in `contexa-demo` below the folder; run it in your application's folder (or with `--dir <that folder>`) to set up your own application |
| `DOCKER_MISSING` / `DOCKER_STOPPED` | Install or start Docker Desktop, or use `--db-url` with your own PostgreSQL |
| `LOCAL_MODEL_NEEDS_GRAPHICS_CARD` | This computer has no NVIDIA graphics card of 8 GB or more and is no Mac with Apple Silicon and 16 GB. Use `--provider openai` or `--provider anthropic`, or a Contexa model server on another computer with `--provider dedicated --llm-url <url>`. A project that was set up with Ollama before keeps it |
| `OLLAMA_MISSING` / `OLLAMA_NOT_ON_CARD` | Install Ollama from https://ollama.com/download and start it, or use `--provider openai`. Outside Docker it is needed where Docker does not reach the graphics card, as on a Mac |
| `STARTER_UNAVAILABLE` | Your build cannot download the Contexa starter; check its network/proxy or repository settings |
| You need the admin-console password | It was shown at the end of `contexa init` and is the value of `contexa.iam.seed.admin.password` in `~/.contexa/credentials.properties`. Contexa creates the account `admin` when the application starts as the same user on the same computer |
| `POC_MODE` | The first trial runs in SHADOW mode. Switch the mode in the admin console, or set `contexa.security.zerotrust.mode: SHADOW` |
| `POC_DATABASE` | `contexa poc` reads the records of your application: start Docker, and start the application once with Contexa |
| The application does not start | Run `contexa doctor` |

---

## Developing the CLI

```bash
git clone https://github.com/contexa-security/contexa-cli
cd contexa-cli
npm ci
npm test
node src/index.js init
```

## License

Apache License 2.0.
