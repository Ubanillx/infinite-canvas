import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

import { ReplyMarkdown } from "./reply-markdown";

export type ReplyBuffer = { current: string };
export type StreamingReplyHandle = { refresh: () => void };

export const StreamingReply = forwardRef<StreamingReplyHandle, { buffer: ReplyBuffer; streaming: boolean }>(function StreamingReply({ buffer, streaming }, ref) {
    const [text, setText] = useState(buffer.current);
    const frame = useRef(0);
    const refresh = useCallback(() => {
        if (frame.current) return;
        frame.current = requestAnimationFrame(() => {
            frame.current = 0;
            setText(buffer.current);
        });
    }, [buffer]);

    useImperativeHandle(ref, () => ({ refresh }), [refresh]);
    useEffect(() => {
        refresh();
        return () => { cancelAnimationFrame(frame.current); frame.current = 0; };
    }, [refresh]);
    useEffect(() => { if (!streaming) refresh(); }, [streaming, refresh]);

    return <div className="min-w-0" aria-busy={streaming}>
        {text ? <ReplyMarkdown text={text} streaming={streaming} /> : streaming ? <span role="status" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <span aria-hidden className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" />正在准备回复…
        </span> : null}
    </div>;
});
