import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useState,
} from "react";

export const LOCALES = ["en", "zh-CN"] as const;
export type Locale = (typeof LOCALES)[number];

// Flat keys keep the catalog easy to diff and let contributors add a locale
// without changing component code. Values with {placeholders} are filled by t().
const en = {
    "language.switch": "Switch language",
    "nav.hello": "Hello",
    "nav.play": "Play",
    "nav.apps": "Apps",
    "nav.community": "Community",
    "nav.docs": "Docs",
    "nav.signIn": "Sign in",
    "nav.menu": "Open menu",
    "nav.navigation": "Site navigation",
    "nav.home": "pollinations.ai home",
    "nav.terms": "Terms",
    "nav.privacy": "Privacy",
    "nav.star": "Star us on GitHub ({count} stars)",
    "nav.discord": "Join the Discord ({count} users online now)",
    "nav.starsLabel": "{count} stars",
    "nav.online": "{count} online",
    "nav.usersOnline": "{count} users online now",
    "footer.build": "Build",
    "footer.explore": "Explore",
    "footer.project": "Project",
    "footer.docs": "Docs",
    "footer.models": "Models",
    "footer.dashboard": "Dashboard",
    "footer.hello": "Hello",
    "footer.apps": "Apps",
    "footer.play": "Play",
    "footer.community": "Community",
    "footer.privacy": "Privacy",
    "footer.terms": "Terms",
    "footer.refunds": "Refunds",
    "footer.social": "Social links",
    "footer.tagline1": "Open infrastructure for AI builders",
    "footer.tagline2": "Built with the community, in the open",
    "footer.payments": "Payments by Stripe",
    "home.eyebrow": "Open infrastructure for AI-natives",
    "home.title": "Models. Agents. Tools. One API.",
    "home.subtitle":
        "The AI-native builder community. Generate images, video, speech, music and text. Build agents and apps.",
    "home.getKey": "Get an API key",
    "home.quickStart": "Quick start",
    "home.requests": "successful API requests in the last hour",
    "play.eyebrow": "Models in the browser",
    "play.title": "Try it out.",
    "play.subtitle": "Create images, video and audio with your own balance.",
    "play.disconnect": "Disconnect app",
    "play.restoreError": "Couldn’t restore the files saved before sign-in.",
    "play.workspace.image": "Image",
    "play.workspace.video": "Video",
    "play.workspace.audio": "Audio",
    "play.workspace.decide": "Decide",
    "play.task": "Playground task",
    "play.signInGitHub": "Sign in with GitHub",
    "play.readDocs": "Read the API docs",
    "voice.dictate": "Dictate with your voice",
    "voice.stop": "Stop recording",
    "voice.recording": "Recording {seconds}s — speak now.",
    "voice.transcribing": "Transcribing…",
    "voice.signIn": "Sign in to use voice input.",
    "voice.denied": "Microphone access was denied. Allow it in your browser.",
    "voice.error": "Voice input did not work. Try again.",
    "voice.nav": "Voice navigation",
    "voice.listening": "Listening… say a page name.",
    "voice.noMatch": "I did not catch a page name.",
    "voice.navDenied": "Voice navigation needs microphone access.",
} as const;

export type MessageKey = keyof typeof en;

const zhCN: Record<MessageKey, string> = {
    "language.switch": "切换语言",
    "nav.hello": "你好",
    "nav.play": "创作",
    "nav.apps": "应用",
    "nav.community": "社区",
    "nav.docs": "文档",
    "nav.signIn": "登录",
    "nav.menu": "打开菜单",
    "nav.navigation": "网站导航",
    "nav.home": "pollinations.ai 首页",
    "nav.terms": "服务条款",
    "nav.privacy": "隐私",
    "nav.star": "在 GitHub 上为我们加星（{count} 星）",
    "nav.discord": "加入 Discord（{count} 人在线）",
    "nav.starsLabel": "{count} 星",
    "nav.online": "{count} 人在线",
    "nav.usersOnline": "{count} 位用户在线",
    "footer.build": "构建",
    "footer.explore": "探索",
    "footer.project": "项目",
    "footer.docs": "文档",
    "footer.models": "模型",
    "footer.dashboard": "控制台",
    "footer.hello": "你好",
    "footer.apps": "应用",
    "footer.play": "创作",
    "footer.community": "社区",
    "footer.privacy": "隐私",
    "footer.terms": "服务条款",
    "footer.refunds": "退款政策",
    "footer.social": "社交链接",
    "footer.tagline1": "面向 AI 开发者的开放基础设施",
    "footer.tagline2": "与社区一起，公开构建",
    "footer.payments": "由 Stripe 提供支付",
    "home.eyebrow": "为 AI 原生开发者提供的开放基础设施",
    "home.title": "模型、智能体、工具，一个 API。",
    "home.subtitle":
        "AI 原生开发者社区。生成图像、视频、语音、音乐和文本，构建智能体和应用。",
    "home.getKey": "获取 API 密钥",
    "home.quickStart": "快速开始",
    "home.requests": "过去一小时成功的 API 请求",
    "play.eyebrow": "浏览器中的模型",
    "play.title": "立即体验。",
    "play.subtitle": "用你自己的余额生成图像、视频和音频。",
    "play.disconnect": "断开应用",
    "play.restoreError": "无法恢复登录前保存的文件。",
    "play.workspace.image": "图像",
    "play.workspace.video": "视频",
    "play.workspace.audio": "音频",
    "play.workspace.decide": "决策",
    "play.task": "创作任务",
    "play.signInGitHub": "使用 GitHub 登录",
    "play.readDocs": "阅读 API 文档",
    "voice.dictate": "语音输入",
    "voice.stop": "停止录音",
    "voice.recording": "正在录音 {seconds} 秒——请说话。",
    "voice.transcribing": "正在转写…",
    "voice.signIn": "登录后即可使用语音输入。",
    "voice.denied": "麦克风访问被拒绝，请在浏览器中允许访问。",
    "voice.error": "语音输入失败，请重试。",
    "voice.nav": "语音导航",
    "voice.listening": "正在聆听…请说出页面名称。",
    "voice.noMatch": "没有听清页面名称。",
    "voice.navDenied": "语音导航需要麦克风权限。",
};

const catalogs: Record<Locale, Record<MessageKey, string>> = {
    en,
    "zh-CN": zhCN,
};

type I18nValue = {
    locale: Locale;
    setLocale: (locale: Locale) => void;
    t: (key: MessageKey, vars?: Record<string, string | number>) => string;
};

const I18nContext = createContext<I18nValue | null>(null);
const STORAGE_KEY = "pollinations.locale";

function storedLocale(): Locale {
    if (typeof window === "undefined") return "en";
    try {
        const stored = window.localStorage.getItem(STORAGE_KEY);
        if (stored === "en" || stored === "zh-CN") return stored;
    } catch {
        // Storage can be unavailable in private modes; fall through.
    }
    return navigator.languages?.some((language) =>
        language.toLowerCase().startsWith("zh"),
    )
        ? "zh-CN"
        : "en";
}

export function I18nProvider({ children }: { children: ReactNode }) {
    const [locale, setLocaleState] = useState<Locale>(storedLocale);

    useEffect(() => {
        document.documentElement.lang = locale;
    }, [locale]);

    const setLocale = useCallback((next: Locale) => {
        setLocaleState(next);
        try {
            window.localStorage.setItem(STORAGE_KEY, next);
        } catch {
            // The in-memory choice still applies for this visit.
        }
    }, []);

    const t = useCallback(
        (key: MessageKey, vars?: Record<string, string | number>) => {
            let message = catalogs[locale][key] ?? en[key];
            if (vars) {
                for (const [name, value] of Object.entries(vars)) {
                    message = message.split(`{${name}}`).join(String(value));
                }
            }
            return message;
        },
        [locale],
    );

    return (
        <I18nContext.Provider value={{ locale, setLocale, t }}>
            {children}
        </I18nContext.Provider>
    );
}

export function useI18n() {
    const value = useContext(I18nContext);
    if (!value) throw new Error("useI18n must be used inside I18nProvider");
    return value;
}

export function useT() {
    return useI18n().t;
}
