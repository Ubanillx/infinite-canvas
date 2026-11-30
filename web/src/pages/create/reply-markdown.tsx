import { memo, useEffect, useState, type ImgHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { Button, Modal } from "antd";
import { Streamdown, type LinkSafetyModalProps, type StreamdownTranslations } from "streamdown";

import { useCopyText } from "@/hooks/use-copy-text";

type ReplyMarkdownProps = { text: string; streaming?: boolean };

const className = "agent-streamdown min-w-0 break-words text-sm leading-relaxed [&_p]:!my-2 [&_ul]:!list-disc [&_ul]:!pl-5 [&_ol]:!list-decimal [&_ol]:!pl-5 [&_li]:!my-1.5";
const controls = { code: { copy: true, download: false }, table: { copy: true, download: false, fullscreen: false } } as const;
const components = { img: ({ alt }: ImgHTMLAttributes<HTMLImageElement>) => <span className="text-muted-foreground">{alt || "图片"}</span> };
const animated = { animation: "fadeIn", duration: 100, sep: "char", stagger: 0 } as const;
const linkSafety = { enabled: true, renderModal: (props: LinkSafetyModalProps) => <LinkConfirm {...props} /> } as const;
const translations = {
    close: "关闭", copied: "已复制", copyCode: "复制代码", copyLink: "复制链接", copyTable: "复制表格",
    copyTableAsCsv: "复制为 CSV", copyTableAsMarkdown: "复制为 Markdown", copyTableAsTsv: "复制为 TSV",
    downloadDiagram: "下载图表", downloadDiagramAsMmd: "下载为 MMD", downloadDiagramAsPng: "下载为 PNG", downloadDiagramAsSvg: "下载为 SVG",
    downloadFile: "下载文件", downloadImage: "下载图片", downloadTable: "下载表格", downloadTableAsCsv: "下载为 CSV", downloadTableAsMarkdown: "下载为 Markdown",
    exitFullscreen: "退出全屏", externalLinkWarning: "即将打开外部链接", imageNotAvailable: "图片不可用",
    mermaidFormatMmd: "MMD", mermaidFormatPng: "PNG", mermaidFormatSvg: "SVG",
    openExternalLink: "打开外部链接？", openLink: "继续打开", tableFormatCsv: "CSV", tableFormatMarkdown: "Markdown", tableFormatTsv: "TSV", viewFullscreen: "全屏查看",
} satisfies StreamdownTranslations;

function LinkConfirm({ url, isOpen, onClose, onConfirm }: LinkSafetyModalProps) {
    const copyText = useCopyText();
    if (!isOpen || typeof document === "undefined") return null;

    return createPortal(<Modal
        open
        centered
        width={420}
        title="打开外部链接？"
        onCancel={onClose}
        mask={{ closable: true }}
        closable={false}
        footer={<div className="flex flex-wrap justify-end gap-2">
            <Button onClick={() => copyText(url, "链接已复制")}>复制链接</Button>
            <Button aria-label="关闭" onClick={onClose}>关闭</Button>
            <Button type="primary" onClick={onConfirm}>继续打开</Button>
        </div>}
    >
        <p className="text-sm text-muted-foreground">即将打开外部链接</p>
        <div className="mt-3 max-h-32 overflow-auto break-all rounded-md bg-muted px-3 py-2.5 font-mono text-xs">{url}</div>
    </Modal>, document.body);
}

function Markdown({ text, streaming, reducedMotion = false }: ReplyMarkdownProps & { reducedMotion?: boolean }) {
    return <Streamdown
        className={className}
        controls={controls}
        components={components}
        linkSafety={linkSafety}
        skipHtml
        mode={streaming ? "streaming" : "static"}
        animated={streaming && !reducedMotion ? animated : false}
        isAnimating={streaming}
        lineNumbers={false}
        translations={translations}
    >{text}</Streamdown>;
}

function StreamingMarkdown({ text }: { text: string }) {
    const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    useEffect(() => {
        const query = window.matchMedia("(prefers-reduced-motion: reduce)");
        const update = () => setReducedMotion(query.matches);
        query.addEventListener("change", update);
        return () => query.removeEventListener("change", update);
    }, []);

    return <Markdown text={text} streaming reducedMotion={reducedMotion} />;
}

export const ReplyMarkdown = memo(function ReplyMarkdown({ text, streaming = false }: ReplyMarkdownProps) {
    return streaming ? <StreamingMarkdown text={text} /> : <Markdown text={text} />;
});
