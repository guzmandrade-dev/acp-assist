export declare function initI18n(requested?: string | null): Promise<string>;
export declare function activeI18nLocale(): string;
export declare function t(id: string, message: string, values?: Record<string, unknown>): string;
export declare function localizeDom(root?: Document | Element): void;
