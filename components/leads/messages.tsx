/* eslint-disable @next/next/no-img-element -- project photos can live on any host the app used */
import { Fragment } from "react";
import type { ChatMessage } from "@/lib/leads/types";
import { cn } from "@/lib/utils";

/** Chat text as WhatsApp shows it: *bold*, and links that open. */
export function ChatText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\*[^*\n]+\*|https:\/\/\S+)/).map((part, i) =>
        /^\*[^*]+\*$/.test(part) ? (
          <strong key={i} className="font-semibold">{part.slice(1, -1)}</strong>
        ) : part.startsWith("https://") ? (
          <a key={i} href={part} target="_blank" rel="noreferrer" className="break-all underline underline-offset-2">{part}</a>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        )
      )}
    </>
  );
}

/** One message. `mine` puts it on the right: the visitor on the enquiry page, the assistant in the portal. */
export function Bubble({ message, mine, children }: { message: Pick<ChatMessage, "text" | "imageUrl">; mine: boolean; children?: React.ReactNode }) {
  return (
    <div className={cn("flex", mine ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[85%] overflow-hidden rounded-xl text-phi-body [line-height:1.5]",
          mine ? "rounded-br-sm bg-primary text-primary-foreground" : "rounded-bl-sm border bg-card"
        )}
      >
        {message.imageUrl && <img src={message.imageUrl} alt="" loading="lazy" className="aspect-[1.618/1] w-80 max-w-full object-cover" />}
        <div className="whitespace-pre-line break-words px-phi-md py-phi-xs">
          <ChatText text={message.text} />
          {children}
        </div>
      </div>
    </div>
  );
}
