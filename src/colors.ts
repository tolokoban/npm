/**
 * ANSI colors for the terminal. Disabled when the output is not a terminal
 * or when NO_COLOR is set; FORCE_COLOR enables them anyway.
 */
const enabled =
    process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0"
        ? true
        : Boolean(process.stdout.isTTY) && !process.env.NO_COLOR

const style =
    (open: number, close: number) =>
    (text: string): string =>
        enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text

export const bold = style(1, 22)
export const dim = style(2, 22)
export const red = style(31, 39)
export const green = style(32, 39)
export const yellow = style(33, 39)
export const blue = style(34, 39)
export const magenta = style(35, 39)
export const cyan = style(36, 39)
