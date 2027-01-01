'use strict';

// The sources of the sample application `contexa init` creates in an empty folder: a small document application with a
// page to look at. An employee signs in, opens a document of the project they work on or one of the HR team, and the
// decision on each of these requests is in the console a moment later.
//
//   plainFiles     compile without Contexa and stay when `contexa reset` takes Contexa out again
//   contexaFiles   use Contexa, so they are written with its dependencies and removed by `contexa reset`
//
// The texts are in the language contexa speaks when it makes the application.

const TEXTS = {
  ko: {
    lang: 'ko',
    app: '문서 관리 예제',
    signOut: '로그아웃',
    listTitle: '문서 목록',
    listLead: '문서를 열 때마다 Contexa가 요청을 판정합니다. 두 종류의 문서를 하나씩 열어 판정을 비교하십시오.',
    projectGroup: '주문 시스템 프로젝트',
    projectNote: 'developer가 담당하는 업무',
    hrGroup: '인사팀',
    hrNote: '인사팀만 사용하는 문서',
    open: '열기',
    decided: 'Contexa가 이 요청을 판정했습니다.',
    decidedNote: '결과와 이유는 관리 콘솔의 판정 기록에 있습니다.',
    console: '관리 콘솔에서 판정 보기',
    consoleNote: '관리자 계정 admin으로 로그인합니다.',
    back: '문서 목록',
    signIn: '로그인',
    signInLead: '계정을 선택하고 로그인을 누르십시오. 예제 계정의 비밀번호는 모두 1111입니다.',
    employee: '직원',
    employeeNote: '문서를 엽니다',
    administrator: '보안 관리자',
    administratorNote: '관리 콘솔에서 판정을 확인합니다',
    password: '비밀번호',
    signInFailed: '아이디 또는 비밀번호가 일치하지 않습니다.',
    projectOwner: '주문 시스템',
    hrOwner: '인사팀',
    documents: [
      ['주문 시스템 화면 설계서', '주문 목록, 주문 상세, 결제 화면의 구성과 이동 순서를 설명합니다.'],
      ['주문 시스템 API 명세서', '주문 조회, 주문 등록, 주문 취소 API의 요청과 응답 형식을 설명합니다.'],
      ['주문 시스템 배포 절차서', '배포 전 확인 항목, 배포 순서, 문제가 발생했을 때의 복구 절차를 설명합니다.'],
      ['2027년 급여 조정안', '직급별 급여 인상률과 적용 시기의 검토 자료입니다.'],
      ['2026년 인사 평가 결과', '팀별 평가 등급과 평가 의견을 정리한 자료입니다.'],
    ],
    responsibility: '주문 시스템 개발 담당',
    displayName: '주문 시스템 개발자',
    projectRule: '프로젝트 문서는 그 프로젝트에 배정된 직원만 사용합니다. 다른 직원은 먼저 결재를 받아야 합니다.',
    hrRule: '급여와 인사 평가 문서는 인사팀만 사용합니다. 다른 부서의 직원은 인사팀장의 결재를 받아야 열람할 수 있습니다.',
  },
  en: {
    lang: 'en',
    app: 'Document sample',
    signOut: 'Sign out',
    listTitle: 'Documents',
    listLead: 'Contexa decides each time you open a document. Open one of each kind, then compare the two decisions.',
    projectGroup: 'Order system project',
    projectNote: 'The work developer is assigned to',
    hrGroup: 'HR team',
    hrNote: 'Documents only the HR team uses',
    open: 'Open',
    decided: 'Contexa decided on this request.',
    decidedNote: 'The decision and its reason are in the decision log of the console.',
    console: 'See the decision in the console',
    consoleNote: 'You sign in there as the administrator, admin.',
    back: 'Documents',
    signIn: 'Sign in',
    signInLead: 'Choose an account and press Sign in. Every sample account has the password 1111.',
    employee: 'Employee',
    employeeNote: 'Opens documents',
    administrator: 'Security administrator',
    administratorNote: 'Sees the decisions in the console',
    password: 'Password',
    signInFailed: 'The user name or the password is not right.',
    projectOwner: 'Order system',
    hrOwner: 'HR team',
    documents: [
      ['Order system screen design', 'The order list, the order details and the payment screen, and how one leads to the next.'],
      ['Order system API reference', 'The requests and responses to read, place and cancel an order.'],
      ['Order system release guide', 'What to check before a release, its steps, and how to go back when something fails.'],
      ['Salary adjustment plan 2027', 'The proposed raise of each grade and when it takes effect.'],
      ['Performance review results 2026', 'The grades and comments of each team.'],
    ],
    responsibility: 'Developer of the order system',
    displayName: 'Order system developer',
    projectRule: 'The documents of a project are used by the employees assigned to it. Everyone else needs an approval first.',
    hrRule: 'Salary and performance review documents are used by the HR team only. An employee of another team may open one'
      + ' only after the head of HR approved it.',
  },
};

const PROJECT = 'ORDER-SYSTEM';
const HR = 'HR-TEAM';

// A Java string literal; the sources are written as UTF-8, which the Maven build of the sample reads them as.
const java = text => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function documentLines(text) {
  return text.documents.map(([title, body], index) => {
    const project = index < 3;
    const no = project ? index + 1 : index + 8;
    return `            new Document(${no}, ${project ? 'PROJECT' : 'HR'}, ${java(title)},\n                    ${java(body)})`;
  }).join(',\n');
}

function plainFiles({ pkg, main, locale }) {
  const text = TEXTS[locale] || TEXTS.en;
  const javaDir = `src/main/java/${pkg.split('.').join('/')}`;
  return {
    [`${javaDir}/${main}.java`]: `package ${pkg};

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ${main} {

    public static void main(String[] args) {
        SpringApplication.run(${main}.class, args);
    }
}
`,
    [`${javaDir}/Document.java`]: `package ${pkg};

/** A document of this sample. It belongs to a project, or to the HR team. */
public record Document(int no, String owner, String title, String text) {

    static final String PROJECT = "${PROJECT}";
    static final String HR = "${HR}";

    public boolean confidential() {
        return HR.equals(owner);
    }

    /** The kind of document the rules of the company are written for. */
    String category() {
        return confidential() ? "HR_DOCUMENTS" : "PROJECT_DOCUMENTS";
    }
}
`,
    [`${javaDir}/DocumentService.java`]: `package ${pkg};

import static ${pkg}.Document.HR;
import static ${pkg}.Document.PROJECT;

import java.util.List;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class DocumentService {

    private static final List<Document> DOCUMENTS = List.of(
${documentLines(text)});

    public List<Document> of(String owner) {
        return DOCUMENTS.stream().filter(document -> document.owner().equals(owner)).toList();
    }

    public Document find(int no) {
        return DOCUMENTS.stream().filter(document -> document.no() == no).findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    public Document open(Document document) {
        return document;
    }
}
`,
    [`${javaDir}/DocumentController.java`]: `package ${pkg};

import java.security.Principal;

import jakarta.servlet.http.HttpServletRequest;

import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;

@Controller
public class DocumentController {

    private final DocumentService documents;

    DocumentController(DocumentService documents) {
        this.documents = documents;
    }

    @GetMapping("/")
    String list(Model model, Principal user) {
        model.addAttribute("user", user == null ? null : user.getName());
        model.addAttribute("projectDocuments", documents.of(Document.PROJECT));
        model.addAttribute("hrDocuments", documents.of(Document.HR));
        return "documents";
    }

    @GetMapping("/documents/{no}")
    String open(@PathVariable int no, HttpServletRequest request, Model model, Principal user) {
        Document document = documents.find(no);
        describe(request, document);
        model.addAttribute("user", user == null ? null : user.getName());
        model.addAttribute("document", documents.open(document));
        return "document";
    }

    /** Says which document is asked for, so that the decision is made on the document and not on a number in an address. */
    private static void describe(HttpServletRequest request, Document document) {
        request.setAttribute("ctxa.context.resourceBusinessLabel", document.title());
        request.setAttribute("ctxa.context.resourceCategory", document.category());
        request.setAttribute("ctxa.context.resourceSensitivity", document.confidential() ? "CONFIDENTIAL" : "INTERNAL");
        request.setAttribute("ctxa.context.isSensitiveResource", document.confidential());
        request.setAttribute("ctxa.context.resourceScope", "projectKey=" + document.owner());
    }
}
`,
    'src/main/resources/templates/documents.html': page(text, text.listTitle, `
    <h1>${text.listTitle}</h1>
    <p class="lead">${text.listLead}</p>
${group(text, text.projectGroup, text.projectNote, 'projectDocuments')}
${group(text, text.hrGroup, text.hrNote, 'hrDocuments')}
${consoleForm(text)}`),
    'src/main/resources/templates/document.html': page(text, text.app, `
    <p class="owner" th:text="\${document.confidential()} ? '${text.hrOwner}' : '${text.projectOwner}'"></p>
    <h1 th:text="\${document.title()}"></h1>
    <p class="paper" th:text="\${document.text()}"></p>
    <div class="decided" th:if="\${user}">
        <b>${text.decided}</b>
        <p>${text.decidedNote}</p>
    </div>
${consoleForm(text)}
    <a class="back" th:href="@{/}">${text.back}</a>`),
    'src/main/resources/static/css/app.css': CSS,
  };
}

function page(text, title, body) {
  return `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org" lang="${text.lang}">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
    <link rel="stylesheet" th:href="@{/css/app.css}">
</head>
<body>
<header>
    <a class="name" th:href="@{/}">${text.app}</a>
    <form th:if="\${user}" th:action="@{/logout}" method="post">
        <span th:text="\${user}"></span>
        <button class="plain">${text.signOut}</button>
    </form>
</header>
<main>${body}
</main>
</body>
</html>
`;
}

function group(text, title, note, list) {
  return `    <section>
        <h2>${title}<small>${note}</small></h2>
        <ul>
            <li th:each="document : \${${list}}">
                <span th:text="\${document.title()}"></span>
                <a class="button" th:href="@{/documents/{no}(no=\${document.no()})}">${text.open}</a>
            </li>
        </ul>
    </section>`;
}

function consoleForm(text) {
  return `    <form class="console" th:if="\${user}" th:action="@{/console}" method="post">
        <button class="button strong">${text.console}</button>
        <span>${text.consoleNote}</span>
    </form>`;
}

// Who signs people in follows the security mode: Contexa (full), or this application with Spring Security of its own (sandbox).
const signInConfig = { full: contexaSignIn, sandbox: applicationSignIn };

function contexaFiles({ pkg, locale, securityMode }) {
  const text = TEXTS[locale] || TEXTS.en;
  const full = securityMode === 'full';
  const javaDir = `src/main/java/${pkg.split('.').join('/')}`;
  return {
    [`${javaDir}/SecurityConfig.java`]: signInConfig[securityMode](pkg),
    [`${javaDir}/SignInController.java`]: full ? sharedSignInController(pkg) : signInController(pkg),
    [`${javaDir}/CompanyRecords.java`]: companyRecords(pkg, text),
    'src/main/resources/templates/login.html': signInPage(text, full),
  };
}

function contexaSignIn(pkg) {
  return `package ${pkg};

import io.contexa.contexaiam.security.xacml.pep.CustomDynamicAuthorizationManager;
import io.contexa.contexaidentity.security.core.config.PlatformConfig;
import io.contexa.contexaidentity.security.core.dsl.IdentityDslRegistry;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;

/**
 * Contexa signs the users of this application in: with the password only, to keep a first try short. Without this class
 * Contexa asks for a second step after the password, a passkey or a code by e-mail.
 */
@Configuration
public class SecurityConfig {

    @Bean
    PlatformConfig platformConfig(IdentityDslRegistry<HttpSecurity> registry,
                                  CustomDynamicAuthorizationManager policies) throws Exception {
        return registry
                .global(http -> http.authorizeHttpRequests(requests -> requests
                        .requestMatchers("/login", "/css/**", "/favicon.ico", "/error").permitAll()
                        .requestMatchers("/contexa/css/**", "/contexa/js/**", "/contexa/img/**", "/images/**").permitAll()
                        .anyRequest().access(policies)))
                // The code by e-mail Contexa asks for when it decides that a request needs another check.
                .mfa(check -> check.urlPrefix("/verify").order(50)
                        .primaryAuthentication(password -> password.formLogin(Customizer.withDefaults()))
                        .ott(Customizer.withDefaults()))
                .session(Customizer.withDefaults())
                .form(password -> password.order(100).loginPage("/login").defaultSuccessUrl("/"))
                .session(Customizer.withDefaults())
                .build();
    }
}
`;
}

function applicationSignIn(pkg) {
  return `package ${pkg};

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

/** The sign-in of this application itself, with Spring Security. Contexa leaves it as it is and reads who signed in. */
@Configuration
public class SecurityConfig {

    @Bean
    SecurityFilterChain applicationChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers("/login", "/css/**", "/favicon.ico", "/error").permitAll()
                        .anyRequest().authenticated())
                .formLogin(form -> form.loginPage("/login"))
                .build();
    }

    @Bean
    UserDetailsService users() {
        return new InMemoryUserDetailsManager(
                User.withUsername("developer").password("{noop}1111").roles("EMPLOYEE").build());
    }
}
`;
}

function sharedSignInController(pkg) {
  return `package ${pkg};

import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.springframework.security.web.savedrequest.HttpSessionRequestCache;
import org.springframework.security.web.savedrequest.SavedRequest;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;

/** The sign-in page, and the way from the documents to the decisions in the console. */
@Controller
public class SignInController {

    @GetMapping("/login")
    String signIn(HttpServletRequest request, HttpServletResponse response, Model model) {
        SavedRequest wanted = new HttpSessionRequestCache().getRequest(request, response);
        boolean console = wanted != null && wanted.getRedirectUrl().contains("/contexa/admin");
        model.addAttribute("account", console ? "admin" : "developer");
        return "login";
    }

    /** The console is for administrators only, so the employee is signed out on the way there. */
    @PostMapping("/console")
    String console(HttpServletRequest request) throws ServletException {
        request.logout();
        return "redirect:/contexa/admin/zero-trust/decisions";
    }
}
`;
}

function signInController(pkg) {
  return `package ${pkg};

import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;

/** The sign-in page, and the way from the documents to the decisions in the console, which has a sign-in of its own. */
@Controller
public class SignInController {

    @GetMapping("/login")
    String signIn(Model model) {
        model.addAttribute("account", "developer");
        return "login";
    }

    @PostMapping("/console")
    String console() {
        return "redirect:/contexa/admin/zero-trust/decisions";
    }
}
`;
}

function companyRecords(pkg, text) {
  return `package ${pkg};

import java.time.Instant;
import java.time.LocalDate;
import java.util.List;

import io.contexa.contexacore.autonomous.company.CompanyRecordSet;
import io.contexa.contexacore.autonomous.company.CompanyRecordStore;

import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * What this company knows about its work: who is assigned to which project, and who may use which documents. Contexa
 * compares each request with these records before the model decides. Change one and open the document again to see
 * what it does to the decision.
 */
@Component
class CompanyRecords {

    private final CompanyRecordStore store;

    CompanyRecords(CompanyRecordStore store) {
        this.store = store;
    }

    @EventListener(ApplicationReadyEvent.class)
    void put() {
        LocalDate today = LocalDate.now();
        store.put(null, new CompanyRecordSet(
                List.of(new CompanyRecordSet.Person("developer", "developer", ${java(text.displayName)})),
                List.of("ASSIGNMENT", "APPROVAL"),
                List.of(new CompanyRecordSet.Assignment("developer", Document.PROJECT, ${java(text.responsibility)},
                        today.minusMonths(6), today.plusMonths(6))),
                null, null, null, null, null, null,
                List.of(rule("PROJECT_DOCUMENTS",
                                ${java(text.projectRule)}),
                        rule("HR_DOCUMENTS",
                                ${java(text.hrRule)})),
                List.of(new CompanyRecordSet.NetworkZone("127.0.0.0/8", "CORPORATE"),
                        new CompanyRecordSet.NetworkZone("::1/128", "CORPORATE"))),
                "document-sample", Instant.now());
    }

    /** A document of the kind needs an approval, unless the employee is assigned to the project it belongs to. */
    private static CompanyRecordSet.Policy rule(String documents, String statement) {
        return new CompanyRecordSet.Policy(documents + "_ACCESS", statement, "APPROVAL", null, List.of("READ"),
                List.of(documents), List.of(new CompanyRecordSet.Policy.Rule("ASSIGNED", null)),
                List.of("ASSIGNMENT", "APPROVAL"), null);
    }
}
`;
}

function signInPage(text, full) {
  return `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org" lang="${text.lang}">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${text.signIn}</title>
    <link rel="stylesheet" th:href="@{/css/app.css}">
</head>
<body class="sign-in">
<main>
    <p class="name">${text.app}</p>
    <h1>${text.signIn}</h1>
    <p class="lead">${text.signInLead}</p>
    <form th:action="@{/login}" method="post">
${account(text, 'developer', text.employee, text.employeeNote)}
${full ? `${account(text, 'admin', text.administrator, text.administratorNote)}\n` : ''}        <label for="password">${text.password}</label>
        <input id="password" name="password" type="password" value="1111" autocomplete="off">
        <p class="failed" th:if="\${param.error}">${text.signInFailed}</p>
        <button class="button strong">${text.signIn}</button>
    </form>
</main>
</body>
</html>
`;
}

function account(text, name, role, note) {
  return `        <label class="account">
            <input type="radio" name="username" value="${name}" th:checked="\${account == '${name}'}">
            <span><b>${role}</b><code>${name}</code><small>${note}</small></span>
        </label>`;
}

const CSS = `:root { --ink: #15213b; --mute: #5a667c; --line: #dce2ec; --soft: #f4f7fb; --blue: #0b5cff; }
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: var(--ink); font: 400 17px/1.6 system-ui, "Malgun Gothic", "Apple SD Gothic Neo", sans-serif; word-break: keep-all; }
h1, h2, p, ul { margin: 0; padding: 0; }
ul { list-style: none; }
button, input { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus-visible { outline: 3px solid var(--blue); outline-offset: 2px; }
header { display: flex; align-items: center; justify-content: space-between; padding: 16px 32px; background: var(--ink); color: #fff; }
header form { display: flex; align-items: center; gap: 16px; }
.name { color: inherit; font-size: 19px; font-weight: 700; text-decoration: none; }
.plain { border: 0; background: none; padding: 4px 0; text-decoration: underline; text-underline-offset: 4px; }
main { max-width: 880px; margin: 0 auto; padding: 40px 32px; }
h1 { font-size: 30px; line-height: 1.3; }
.lead { margin-top: 8px; color: var(--mute); }
section { margin-top: 32px; }
h2 { display: flex; align-items: baseline; gap: 12px; padding-bottom: 8px; border-bottom: 2px solid var(--ink); font-size: 20px; }
h2 small { color: var(--mute); font-size: 16px; font-weight: 400; }
li { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--line); }
.button { display: inline-block; border: 1px solid #aeb9cb; border-radius: 8px; background: #fff; padding: 8px 20px; color: var(--ink); font-weight: 600; text-decoration: none; }
.button:hover { border-color: var(--ink); }
.strong { border-color: var(--blue); background: var(--blue); color: #fff; }
.strong:hover { border-color: #0848c9; background: #0848c9; }
.console { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; margin-top: 32px; }
.console span { color: var(--mute); font-size: 16px; }
.owner { color: var(--mute); }
.paper { margin-top: 24px; border: 1px solid var(--line); border-radius: 8px; padding: 32px; font-size: 18px; }
.decided { margin-top: 24px; border-radius: 8px; background: #e9f0ff; padding: 16px 24px; }
.decided + .console { margin-top: 16px; }
.back { display: inline-block; margin-top: 24px; color: var(--ink); text-underline-offset: 4px; }
.sign-in { min-height: 100vh; display: grid; place-items: center; background: var(--soft); }
.sign-in main { width: min(480px, 100vw - 32px); margin: 32px 0; border: 1px solid var(--line); border-radius: 12px; background: #fff; }
.sign-in .name { margin-bottom: 16px; color: var(--mute); font-size: 17px; }
.sign-in form { display: grid; gap: 12px; margin-top: 24px; }
.account { display: flex; align-items: center; gap: 16px; border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; cursor: pointer; }
.account:has(:checked) { border-color: var(--blue); box-shadow: inset 0 0 0 1px var(--blue); }
.account input { width: 20px; height: 20px; margin: 0; accent-color: var(--blue); }
.account span { display: grid; grid-template-columns: auto 1fr; gap: 0 10px; align-items: baseline; }
.account code { font: 600 16px/1.6 Consolas, monospace; color: var(--blue); }
.account small { grid-column: 1 / -1; color: var(--mute); font-size: 16px; }
.sign-in input[type=password] { border: 1px solid #aeb9cb; border-radius: 8px; padding: 10px 14px; }
.sign-in .button { padding: 12px 20px; }
.failed { color: #bf2318; }
`;

module.exports = { plainFiles, contexaFiles };
