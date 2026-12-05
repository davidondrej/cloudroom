/**
 * @license
 * Local TypeScript port of @radix-ui/react-alert-dialog 1.1.19, with its scoped
 * context, ref-composing, and event-handler helpers from @radix-ui/react-context
 * 1.2.0, @radix-ui/react-compose-refs 1.1.3, and @radix-ui/primitive 1.1.5
 * (https://github.com/radix-ui/primitives).
 *
 * MIT License
 *
 * Copyright (c) 2022 WorkOS
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
// Delegates all dialog/portal/overlay/focus/dismissable-layer mechanics to
// @radix-ui/react-dialog, matching @radix-ui/react-alert-dialog 1.1.19.
// Radix ran uncompiled, so the React Compiler must not memoize this file either.
"use no memo";

import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { createDialogScope } from "@radix-ui/react-dialog";

type Scope<C = any> = { [scopeName: string]: React.Context<C>[] } | undefined;
type ScopeHook = (scope: Scope) => { [__scopeProp: string]: Scope };
interface CreateScope {
  scopeName: string;
  (): ScopeHook;
}
type ScopedProps<P> = P & { __scopeAlertDialog?: Scope };
type PossibleRef<T> = React.Ref<T> | undefined;

type AlertDialogCancelElement = React.ComponentRef<
  typeof DialogPrimitive.Close
>;

interface AlertDialogContentContextValue {
  cancelRef: React.RefObject<AlertDialogCancelElement | null>;
}

const ROOT_NAME = "AlertDialog";
const TRIGGER_NAME = "AlertDialogTrigger";
const PORTAL_NAME = "AlertDialogPortal";
const OVERLAY_NAME = "AlertDialogOverlay";
const CONTENT_NAME = "AlertDialogContent";
const TITLE_NAME = "AlertDialogTitle";
const DESCRIPTION_NAME = "AlertDialogDescription";
const ACTION_NAME = "AlertDialogAction";
const CANCEL_NAME = "AlertDialogCancel";

const AlertDialogContentBaseContext = React.createContext<
  AlertDialogContentContextValue | undefined
>(undefined);
AlertDialogContentBaseContext.displayName = `${CONTENT_NAME}Context`;
const useDialogScope = createDialogScope();

function setRef<T>(ref: PossibleRef<T>, value: T | null) {
  if (typeof ref === "function") {
    return ref(value);
  } else if (ref !== null && ref !== undefined) {
    ref.current = value;
  }
}

function useComposedRefs<T>(first: PossibleRef<T>, second: PossibleRef<T>) {
  return React.useCallback(
    (node: T | null) => {
      const refs: [PossibleRef<T>, PossibleRef<T>] = [first, second];
      let hasCleanup = false;
      const cleanups = refs.map((ref) => {
        const cleanup = setRef(ref, node);
        if (!hasCleanup && typeof cleanup === "function") {
          hasCleanup = true;
        }
        return cleanup;
      });
      if (hasCleanup) {
        return () => {
          for (let i = 0; i < cleanups.length; i++) {
            const cleanup = cleanups[i];
            if (typeof cleanup === "function") {
              cleanup();
            } else {
              setRef(refs[i], null);
            }
          }
        };
      }
    },
    [first, second],
  );
}

const createBaseAlertDialogScope: CreateScope = () => {
  const scopeContexts = [
    React.createContext<AlertDialogContentContextValue | undefined>(undefined),
  ];
  return function useScope(scope: Scope) {
    const contexts = scope?.[ROOT_NAME] || scopeContexts;
    return React.useMemo(
      () => ({ [`__scope${ROOT_NAME}`]: { ...scope, [ROOT_NAME]: contexts } }),
      [scope, contexts],
    );
  };
};
createBaseAlertDialogScope.scopeName = ROOT_NAME;

const createAlertDialogScope: CreateScope = () => {
  const useAlertDialogScope = createBaseAlertDialogScope();
  const useScopedDialog = createDialogScope();
  const dialogScopeName = createDialogScope.scopeName;
  return function useComposedAlertDialogScope(overrideScopes: Scope) {
    const alertDialogScope =
      useAlertDialogScope(overrideScopes)[`__scope${ROOT_NAME}`];
    const dialogScope =
      useScopedDialog(overrideScopes)[`__scope${dialogScopeName}`];
    return React.useMemo(
      () => ({
        [`__scope${ROOT_NAME}`]: { ...alertDialogScope, ...dialogScope },
      }),
      [alertDialogScope, dialogScope],
    );
  };
};
createAlertDialogScope.scopeName = ROOT_NAME;

const AlertDialogContentProvider: React.FC<
  AlertDialogContentContextValue & {
    scope: Scope<AlertDialogContentContextValue>;
    children: React.ReactNode;
  }
> = ({ scope, cancelRef, children }) => {
  const Context = scope?.[ROOT_NAME]?.[0] || AlertDialogContentBaseContext;
  const value = React.useMemo(() => ({ cancelRef }), [cancelRef]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
};
AlertDialogContentProvider.displayName = `${CONTENT_NAME}Provider`;

function useAlertDialogContentContext(
  consumerName: string,
  scope: Scope<AlertDialogContentContextValue | undefined>,
): AlertDialogContentContextValue {
  const Context = scope?.[ROOT_NAME]?.[0] || AlertDialogContentBaseContext;
  const context = React.useContext(Context);
  if (context) return context;
  throw new Error(
    `\`${consumerName}\` must be used within \`${CONTENT_NAME}\``,
  );
}

type DialogProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Root>;
interface AlertDialogProps extends Omit<DialogProps, "modal"> {}

const AlertDialog: React.FC<AlertDialogProps> = (
  props: ScopedProps<AlertDialogProps>,
) => {
  const { __scopeAlertDialog, ...alertDialogProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  return (
    <DialogPrimitive.Root {...dialogScope} {...alertDialogProps} modal={true} />
  );
};
AlertDialog.displayName = ROOT_NAME;

type AlertDialogTriggerElement = React.ComponentRef<
  typeof DialogPrimitive.Trigger
>;
type DialogTriggerProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Trigger
>;
interface AlertDialogTriggerProps extends DialogTriggerProps {}

const AlertDialogTrigger = React.forwardRef<
  AlertDialogTriggerElement,
  AlertDialogTriggerProps
>((props: ScopedProps<AlertDialogTriggerProps>, forwardedRef) => {
  const { __scopeAlertDialog, ...triggerProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  return (
    <DialogPrimitive.Trigger
      {...dialogScope}
      {...triggerProps}
      ref={forwardedRef}
    />
  );
});
AlertDialogTrigger.displayName = TRIGGER_NAME;

type DialogPortalProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Portal
>;
interface AlertDialogPortalProps extends DialogPortalProps {}

const AlertDialogPortal: React.FC<AlertDialogPortalProps> = (
  props: ScopedProps<AlertDialogPortalProps>,
) => {
  const { __scopeAlertDialog, ...portalProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  return <DialogPrimitive.Portal {...dialogScope} {...portalProps} />;
};
AlertDialogPortal.displayName = PORTAL_NAME;

type AlertDialogOverlayElement = React.ComponentRef<
  typeof DialogPrimitive.Overlay
>;
type DialogOverlayProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Overlay
>;
interface AlertDialogOverlayProps extends DialogOverlayProps {}

const AlertDialogOverlay = React.forwardRef<
  AlertDialogOverlayElement,
  AlertDialogOverlayProps
>((props: ScopedProps<AlertDialogOverlayProps>, forwardedRef) => {
  const { __scopeAlertDialog, ...overlayProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  return (
    <DialogPrimitive.Overlay
      {...dialogScope}
      {...overlayProps}
      ref={forwardedRef}
    />
  );
});
AlertDialogOverlay.displayName = OVERLAY_NAME;

type AlertDialogContentElement = React.ComponentRef<
  typeof DialogPrimitive.Content
>;
type DialogContentProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Content
>;
interface AlertDialogContentProps extends Omit<
  DialogContentProps,
  "onPointerDownOutside" | "onInteractOutside"
> {}

const AlertDialogContent = React.forwardRef<
  AlertDialogContentElement,
  AlertDialogContentProps
>((props: ScopedProps<AlertDialogContentProps>, forwardedRef) => {
  const { __scopeAlertDialog, children, ...contentProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  const contentRef = React.useRef<AlertDialogContentElement>(null);
  const composedRefs = useComposedRefs(forwardedRef, contentRef);
  const cancelRef = React.useRef<AlertDialogCancelElement | null>(null);

  return (
    <AlertDialogContentProvider
      scope={__scopeAlertDialog}
      cancelRef={cancelRef}
    >
      <DialogPrimitive.Content
        role="alertdialog"
        {...dialogScope}
        {...contentProps}
        ref={composedRefs}
        onOpenAutoFocus={(event) => {
          contentProps.onOpenAutoFocus?.(event);
          if (!event || !event.defaultPrevented) {
            event.preventDefault();
            cancelRef.current?.focus({ preventScroll: true });
          }
        }}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        {children}
      </DialogPrimitive.Content>
    </AlertDialogContentProvider>
  );
});
AlertDialogContent.displayName = CONTENT_NAME;

type AlertDialogTitleElement = React.ComponentRef<typeof DialogPrimitive.Title>;
type DialogTitleProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Title
>;
interface AlertDialogTitleProps extends DialogTitleProps {}

const AlertDialogTitle = React.forwardRef<
  AlertDialogTitleElement,
  AlertDialogTitleProps
>((props: ScopedProps<AlertDialogTitleProps>, forwardedRef) => {
  const { __scopeAlertDialog, ...titleProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  return (
    <DialogPrimitive.Title
      {...dialogScope}
      {...titleProps}
      ref={forwardedRef}
    />
  );
});
AlertDialogTitle.displayName = TITLE_NAME;

type AlertDialogDescriptionElement = React.ComponentRef<
  typeof DialogPrimitive.Description
>;
type DialogDescriptionProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Description
>;
interface AlertDialogDescriptionProps extends DialogDescriptionProps {}

const AlertDialogDescription = React.forwardRef<
  AlertDialogDescriptionElement,
  AlertDialogDescriptionProps
>((props: ScopedProps<AlertDialogDescriptionProps>, forwardedRef) => {
  const { __scopeAlertDialog, ...descriptionProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  return (
    <DialogPrimitive.Description
      {...dialogScope}
      {...descriptionProps}
      ref={forwardedRef}
    />
  );
});
AlertDialogDescription.displayName = DESCRIPTION_NAME;

type AlertDialogActionElement = React.ComponentRef<
  typeof DialogPrimitive.Close
>;
type DialogCloseProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Close
>;
interface AlertDialogActionProps extends DialogCloseProps {}

const AlertDialogAction = React.forwardRef<
  AlertDialogActionElement,
  AlertDialogActionProps
>((props: ScopedProps<AlertDialogActionProps>, forwardedRef) => {
  const { __scopeAlertDialog, ...actionProps } = props;
  const dialogScope = useDialogScope(__scopeAlertDialog);
  return (
    <DialogPrimitive.Close
      {...dialogScope}
      {...actionProps}
      ref={forwardedRef}
    />
  );
});
AlertDialogAction.displayName = ACTION_NAME;

interface AlertDialogCancelProps extends DialogCloseProps {}

const AlertDialogCancel = React.forwardRef<
  AlertDialogCancelElement,
  AlertDialogCancelProps
>((props: ScopedProps<AlertDialogCancelProps>, forwardedRef) => {
  const { __scopeAlertDialog, ...cancelProps } = props;
  const { cancelRef } = useAlertDialogContentContext(
    CANCEL_NAME,
    __scopeAlertDialog,
  );
  const dialogScope = useDialogScope(__scopeAlertDialog);
  const ref = useComposedRefs(forwardedRef, cancelRef);
  return <DialogPrimitive.Close {...dialogScope} {...cancelProps} ref={ref} />;
});
AlertDialogCancel.displayName = CANCEL_NAME;

const Root = AlertDialog;
const Trigger = AlertDialogTrigger;
const Portal = AlertDialogPortal;
const Overlay = AlertDialogOverlay;
const Content = AlertDialogContent;
const Action = AlertDialogAction;
const Cancel = AlertDialogCancel;
const Title = AlertDialogTitle;
const Description = AlertDialogDescription;

export {
  createAlertDialogScope,
  //
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogPortal,
  AlertDialogOverlay,
  AlertDialogContent,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogTitle,
  AlertDialogDescription,
  //
  Root,
  Trigger,
  Portal,
  Overlay,
  Content,
  Action,
  Cancel,
  Title,
  Description,
};
export type {
  AlertDialogProps,
  AlertDialogTriggerProps,
  AlertDialogPortalProps,
  AlertDialogOverlayProps,
  AlertDialogContentProps,
  AlertDialogActionProps,
  AlertDialogCancelProps,
  AlertDialogTitleProps,
  AlertDialogDescriptionProps,
};
