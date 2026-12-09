import * as v from 'valibot';

/**
 * Characters that make a name read as something it isn't: control characters (\p{Cc}); every format character
 * (\p{Cf}: zero-width and bidi marks, overrides and isolates, the soft hyphen, tag characters and so on) except the
 * zero-width joiner U+200D, which emoji sequences such as 👨‍💻 are built with; and the blank "letters" Hangul filler
 * (U+3164, U+115F, U+1160, U+FFA0) and braille blank (U+2800).
 */
const HIDDEN_CHARS = /[\p{Cc}\u3164\u115F\u1160\uFFA0\u2800]|(?!\u200D)\p{Cf}/u;
export const noHiddenChars = v.check((name: string) => !HIDDEN_CHARS.test(name), 'Names can’t contain control or invisible characters.');
/**
 * A name must show something: at least one letter, number, symbol or punctuation mark. Whitespace, joiners, combining
 * marks and variation selectors alone show nothing. Empty is left to minLength (or to a default).
 */
export const visibleChar = (message: string) => v.check((name: string) => name === '' || /[\p{L}\p{N}\p{S}\p{P}]/u.test(name), message);
export const PROFILE_NAME_REQUIRED = 'Enter your name.';
export const ProfileName = v.pipe(v.string(), v.trim(), v.minLength(1, PROFILE_NAME_REQUIRED), visibleChar(PROFILE_NAME_REQUIRED), v.maxLength(80, 'Names are 80 characters or fewer.'), noHiddenChars);

export const WORKSPACE_NAME_REQUIRED = 'Name the workspace.';
/** A workspace's name: 1 to 60 characters, refused like a profile name (FM-62's rule). */
export const WorkspaceName = v.pipe(v.string(), v.trim(), v.minLength(1, WORKSPACE_NAME_REQUIRED), visibleChar(WORKSPACE_NAME_REQUIRED), v.maxLength(60, 'Workspace names are 60 characters or fewer.'), noHiddenChars);
