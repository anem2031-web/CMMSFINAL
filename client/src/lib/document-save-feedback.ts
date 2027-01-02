import type { TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { toast } from "sonner";
import type { AppRouter } from "../../../server/routers";
import { isDocumentSave, reservationExhausted } from "../../../shared/document-save";

// Purchase forms label their own submit buttons. For other numbered actions
// keep the mutation pending until the user chooses to retry or dismisses.
// Never resubmit on a timer, a transport error or an uncertain result.
export const documentSaveFeedback: TRPCLink<AppRouter> = () => ({ op, next }) => {
  if (op.type !== "mutation" || !isDocumentSave(op.path) ||
      ["purchaseOrders.create","purchaseOrders.saveDraft","purchaseOrders.submitDraft"].includes(op.path))
    return next(op);
  return observable(observer => {
    const location = window.location.href;
    let active = true;
    let subscription: { unsubscribe(): void } | undefined;
    let notice: string | number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function clear() {
      clearTimeout(timer);
      if (notice !== undefined) toast.dismiss(notice);
      notice = undefined;
    }
    function send() {
      timer = setTimeout(() => {
        if (active && location === window.location.href) notice = toast.loading("جارٍ الحفظ، يرجى الانتظار");
      }, 800);
      subscription = next(op).subscribe({
        next: value => observer.next(value),
        complete: () => observer.complete(),
        error(error) {
          clear();
          if (error.message !== reservationExhausted || error.data?.code !== "SERVICE_UNAVAILABLE" ||
              location !== window.location.href) return observer.error(error);
          let answered = false;
          function finish(retry: boolean) {
            if (answered || !active) return;
            answered = true;
            clear();
            if (retry && location === window.location.href && !op.signal?.aborted) send();
            else observer.error(error);
          }
          notice = toast.error(reservationExhausted, {
            duration: 12000,
            action: { label: "إعادة المحاولة", onClick: () => finish(true) },
            cancel: { label: "إغلاق", onClick: () => finish(false) },
            onDismiss: () => finish(false),
            onAutoClose: () => finish(false),
          });
          timer = setTimeout(() => finish(false), 13000);
        },
      });
    }
    send();
    return () => { active = false; clear(); subscription?.unsubscribe(); };
  });
};
