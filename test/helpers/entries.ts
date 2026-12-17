interface Message { role: string; content: unknown }

export const messagesOf = (entries: Array<{ type: string; message?: unknown }>): Message[] => entries.flatMap((e) => (e.type === 'message' ? [e.message as Message] : []));
