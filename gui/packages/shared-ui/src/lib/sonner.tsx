/**
 * @license
 * Local TypeScript port of sonner 1.7.4 (https://github.com/emilkowalski/sonner),
 * incorporating Cloudroom's touch-swipe axis-locking, pointer-cancellation reset,
 * and dragged-button click-suppression refinements.
 *
 * MIT License
 *
 * Copyright (c) 2023 Emil Kowalski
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
// Sonner ran uncompiled, so the React Compiler must not memoize this file either.
"use no memo";

import React, { forwardRef, isValidElement } from "react";
import ReactDOM from "react-dom";

type ToastTypes =
  | "normal"
  | "action"
  | "success"
  | "info"
  | "warning"
  | "error"
  | "loading"
  | "default";

type PromiseT<Data = any> = Promise<Data> | (() => Promise<Data>);

type PromiseTResult<Data = any> =
  | string
  | React.ReactNode
  | ((
      data: Data,
    ) => React.ReactNode | string | Promise<React.ReactNode | string>);

type PromiseExternalToast = Omit<ExternalToast, "description">;

type PromiseData<ToastData = any> = PromiseExternalToast & {
  loading?: string | React.ReactNode;
  success?: PromiseTResult<ToastData>;
  error?: PromiseTResult;
  description?: PromiseTResult;
  finally?: () => void | Promise<void>;
};

interface ToastClassnames {
  toast?: string;
  title?: string;
  description?: string;
  loader?: string;
  closeButton?: string;
  cancelButton?: string;
  actionButton?: string;
  success?: string;
  error?: string;
  info?: string;
  warning?: string;
  loading?: string;
  default?: string;
  content?: string;
  icon?: string;
}

interface ToastIcons {
  success?: React.ReactNode;
  info?: React.ReactNode;
  warning?: React.ReactNode;
  error?: React.ReactNode;
  loading?: React.ReactNode;
  close?: React.ReactNode;
}

interface Action {
  label: React.ReactNode;
  onClick: (event: React.MouseEvent<HTMLButtonElement, MouseEvent>) => void;
  actionButtonStyle?: React.CSSProperties;
}

interface ToastT {
  id: number | string;
  title?: (() => React.ReactNode) | React.ReactNode;
  type?: ToastTypes;
  icon?: React.ReactNode;
  jsx?: React.ReactNode;
  richColors?: boolean;
  invert?: boolean;
  closeButton?: boolean;
  dismissible?: boolean;
  description?: (() => React.ReactNode) | React.ReactNode;
  duration?: number;
  delete?: boolean;
  action?: Action | React.ReactNode;
  cancel?: Action | React.ReactNode;
  onDismiss?: (toast: ToastT) => void;
  onAutoClose?: (toast: ToastT) => void;
  promise?: PromiseT;
  cancelButtonStyle?: React.CSSProperties;
  actionButtonStyle?: React.CSSProperties;
  style?: React.CSSProperties;
  unstyled?: boolean;
  className?: string;
  classNames?: ToastClassnames;
  descriptionClassName?: string;
  position?: Position;
}

type Position =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "top-center"
  | "bottom-center";

interface HeightT {
  height: number;
  toastId: number | string;
  position?: Position | undefined;
}

interface ToastOptions {
  className?: string;
  closeButton?: boolean;
  descriptionClassName?: string;
  style?: React.CSSProperties;
  cancelButtonStyle?: React.CSSProperties;
  actionButtonStyle?: React.CSSProperties;
  duration?: number;
  unstyled?: boolean;
  classNames?: ToastClassnames;
}

type Offset =
  | {
      top?: string | number;
      right?: string | number;
      bottom?: string | number;
      left?: string | number;
    }
  | string
  | number;

interface ToasterProps {
  invert?: boolean;
  theme?: "light" | "dark" | "system";
  position?: Position;
  hotkey?: string[];
  richColors?: boolean;
  expand?: boolean;
  duration?: number;
  gap?: number;
  visibleToasts?: number;
  closeButton?: boolean;
  toastOptions?: ToastOptions;
  className?: string;
  style?: React.CSSProperties;
  offset?: Offset;
  mobileOffset?: Offset;
  dir?: "rtl" | "ltr" | "auto";
  swipeDirections?: SwipeDirection[];
  /**
   * @deprecated Please use the `icons` prop instead:
   * ```jsx
   * <Toaster
   *   icons={{ loading: <LoadingIcon /> }}
   * />
   * ```
   */
  loadingIcon?: React.ReactNode;
  icons?: ToastIcons;
  containerAriaLabel?: string;
  pauseWhenPageIsHidden?: boolean;
}

type SwipeDirection = "top" | "right" | "bottom" | "left";

interface ToastProps {
  toast: ToastT;
  toasts: ToastT[];
  index: number;
  swipeDirections?: SwipeDirection[] | undefined;
  expanded: boolean;
  invert?: boolean | undefined;
  heights: HeightT[];
  setHeights: React.Dispatch<React.SetStateAction<HeightT[]>>;
  removeToast: (toast: ToastT) => void;
  gap: number;
  position: Position;
  visibleToasts: number;
  expandByDefault?: boolean | undefined;
  closeButton?: boolean | undefined;
  interacting: boolean;
  style?: React.CSSProperties | undefined;
  cancelButtonStyle?: React.CSSProperties | undefined;
  actionButtonStyle?: React.CSSProperties | undefined;
  duration?: number | undefined;
  className?: string | undefined;
  unstyled?: boolean | undefined;
  descriptionClassName?: string | undefined;
  loadingIcon?: React.ReactNode | undefined;
  classNames?: ToastClassnames | undefined;
  icons?: ToastIcons | undefined;
  closeButtonAriaLabel?: string | undefined;
  pauseWhenPageIsHidden?: boolean | undefined;
  defaultRichColors?: boolean | undefined;
}

interface ToastToDismiss {
  id: number | string;
  dismiss: boolean;
}

type ExternalToast = Omit<
  ToastT,
  "id" | "type" | "title" | "jsx" | "delete" | "promise"
> & {
  id?: number | string;
};

type titleT = (() => React.ReactNode) | React.ReactNode;

interface PointerStartState {
  button: HTMLButtonElement | null;
  dragged: boolean;
  pointerId: number;
  x: number;
  y: number;
}

function isAction(action: Action | React.ReactNode): action is Action {
  return (action as Action).label !== undefined;
}

const SONNER_CSS =
  ':where(html[dir="ltr"]),:where([data-sonner-toaster][dir="ltr"]){--toast-icon-margin-start: -3px;--toast-icon-margin-end: 4px;--toast-svg-margin-start: -1px;--toast-svg-margin-end: 0px;--toast-button-margin-start: auto;--toast-button-margin-end: 0;--toast-close-button-start: 0;--toast-close-button-end: unset;--toast-close-button-transform: translate(-35%, -35%)}:where(html[dir="rtl"]),:where([data-sonner-toaster][dir="rtl"]){--toast-icon-margin-start: 4px;--toast-icon-margin-end: -3px;--toast-svg-margin-start: 0px;--toast-svg-margin-end: -1px;--toast-button-margin-start: 0;--toast-button-margin-end: auto;--toast-close-button-start: unset;--toast-close-button-end: 0;--toast-close-button-transform: translate(35%, -35%)}:where([data-sonner-toaster]){position:fixed;width:var(--width);font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica Neue,Arial,Noto Sans,sans-serif,Apple Color Emoji,Segoe UI Emoji,Segoe UI Symbol,Noto Color Emoji;--gray1: hsl(0, 0%, 99%);--gray2: hsl(0, 0%, 97.3%);--gray3: hsl(0, 0%, 95.1%);--gray4: hsl(0, 0%, 93%);--gray5: hsl(0, 0%, 90.9%);--gray6: hsl(0, 0%, 88.7%);--gray7: hsl(0, 0%, 85.8%);--gray8: hsl(0, 0%, 78%);--gray9: hsl(0, 0%, 56.1%);--gray10: hsl(0, 0%, 52.3%);--gray11: hsl(0, 0%, 43.5%);--gray12: hsl(0, 0%, 9%);--border-radius: 8px;box-sizing:border-box;padding:0;margin:0;list-style:none;outline:none;z-index:999999999;transition:transform .4s ease}:where([data-sonner-toaster][data-lifted="true"]){transform:translateY(-10px)}@media (hover: none) and (pointer: coarse){:where([data-sonner-toaster][data-lifted="true"]){transform:none}}:where([data-sonner-toaster][data-x-position="right"]){right:var(--offset-right)}:where([data-sonner-toaster][data-x-position="left"]){left:var(--offset-left)}:where([data-sonner-toaster][data-x-position="center"]){left:50%;transform:translate(-50%)}:where([data-sonner-toaster][data-y-position="top"]){top:var(--offset-top)}:where([data-sonner-toaster][data-y-position="bottom"]){bottom:var(--offset-bottom)}:where([data-sonner-toast]){--y: translateY(100%);--lift-amount: calc(var(--lift) * var(--gap));z-index:var(--z-index);position:absolute;opacity:0;transform:var(--y);filter:blur(0);touch-action:none;transition:transform .4s,opacity .4s,height .4s,box-shadow .2s;box-sizing:border-box;outline:none;overflow-wrap:anywhere}:where([data-sonner-toast][data-styled="true"]){padding:16px;background:var(--normal-bg);border:1px solid var(--normal-border);color:var(--normal-text);border-radius:var(--border-radius);box-shadow:0 4px 12px #0000001a;width:var(--width);font-size:13px;display:flex;align-items:center;gap:6px}:where([data-sonner-toast]:focus-visible){box-shadow:0 4px 12px #0000001a,0 0 0 2px #0003}:where([data-sonner-toast][data-y-position="top"]){top:0;--y: translateY(-100%);--lift: 1;--lift-amount: calc(1 * var(--gap))}:where([data-sonner-toast][data-y-position="bottom"]){bottom:0;--y: translateY(100%);--lift: -1;--lift-amount: calc(var(--lift) * var(--gap))}:where([data-sonner-toast]) :where([data-description]){font-weight:400;line-height:1.4;color:inherit}:where([data-sonner-toast]) :where([data-title]){font-weight:500;line-height:1.5;color:inherit}:where([data-sonner-toast]) :where([data-icon]){display:flex;height:16px;width:16px;position:relative;justify-content:flex-start;align-items:center;flex-shrink:0;margin-left:var(--toast-icon-margin-start);margin-right:var(--toast-icon-margin-end)}:where([data-sonner-toast][data-promise="true"]) :where([data-icon])>svg{opacity:0;transform:scale(.8);transform-origin:center;animation:sonner-fade-in .3s ease forwards}:where([data-sonner-toast]) :where([data-icon])>*{flex-shrink:0}:where([data-sonner-toast]) :where([data-icon]) svg{margin-left:var(--toast-svg-margin-start);margin-right:var(--toast-svg-margin-end)}:where([data-sonner-toast]) :where([data-content]){display:flex;flex-direction:column;gap:2px}[data-sonner-toast][data-styled=true] [data-button]{border-radius:4px;padding-left:8px;padding-right:8px;height:24px;font-size:12px;color:var(--normal-bg);background:var(--normal-text);margin-left:var(--toast-button-margin-start);margin-right:var(--toast-button-margin-end);border:none;cursor:pointer;outline:none;display:flex;align-items:center;flex-shrink:0;transition:opacity .4s,box-shadow .2s}:where([data-sonner-toast]) :where([data-button]):focus-visible{box-shadow:0 0 0 2px #0006}:where([data-sonner-toast]) :where([data-button]):first-of-type{margin-left:var(--toast-button-margin-start);margin-right:var(--toast-button-margin-end)}:where([data-sonner-toast]) :where([data-cancel]){color:var(--normal-text);background:rgba(0,0,0,.08)}:where([data-sonner-toast][data-theme="dark"]) :where([data-cancel]){background:rgba(255,255,255,.3)}:where([data-sonner-toast]) :where([data-close-button]){position:absolute;left:var(--toast-close-button-start);right:var(--toast-close-button-end);top:0;height:20px;width:20px;display:flex;justify-content:center;align-items:center;padding:0;color:var(--gray12);border:1px solid var(--gray4);transform:var(--toast-close-button-transform);border-radius:50%;cursor:pointer;z-index:1;transition:opacity .1s,background .2s,border-color .2s}[data-sonner-toast] [data-close-button]{background:var(--gray1)}:where([data-sonner-toast]) :where([data-close-button]):focus-visible{box-shadow:0 4px 12px #0000001a,0 0 0 2px #0003}:where([data-sonner-toast]) :where([data-disabled="true"]){cursor:not-allowed}:where([data-sonner-toast]):hover :where([data-close-button]):hover{background:var(--gray2);border-color:var(--gray5)}:where([data-sonner-toast][data-swiping="true"]):before{content:"";position:absolute;left:-50%;right:-50%;height:100%;z-index:-1}:where([data-sonner-toast][data-y-position="top"][data-swiping="true"]):before{bottom:50%;transform:scaleY(3) translateY(50%)}:where([data-sonner-toast][data-y-position="bottom"][data-swiping="true"]):before{top:50%;transform:scaleY(3) translateY(-50%)}:where([data-sonner-toast][data-swiping="false"][data-removed="true"]):before{content:"";position:absolute;inset:0;transform:scaleY(2)}:where([data-sonner-toast]):after{content:"";position:absolute;left:0;height:calc(var(--gap) + 1px);bottom:100%;width:100%}:where([data-sonner-toast][data-mounted="true"]){--y: translateY(0);opacity:1}:where([data-sonner-toast][data-expanded="false"][data-front="false"]){--scale: var(--toasts-before) * .05 + 1;--y: translateY(calc(var(--lift-amount) * var(--toasts-before))) scale(calc(-1 * var(--scale)));height:var(--front-toast-height)}:where([data-sonner-toast])>*{transition:opacity .4s}:where([data-sonner-toast][data-expanded="false"][data-front="false"][data-styled="true"])>*{opacity:0}:where([data-sonner-toast][data-visible="false"]){opacity:0;pointer-events:none}:where([data-sonner-toast][data-mounted="true"][data-expanded="true"]){--y: translateY(calc(var(--lift) * var(--offset)));height:var(--initial-height)}:where([data-sonner-toast][data-removed="true"][data-front="true"][data-swipe-out="false"]){--y: translateY(calc(var(--lift) * -100%));opacity:0}:where([data-sonner-toast][data-removed="true"][data-front="false"][data-swipe-out="false"][data-expanded="true"]){--y: translateY(calc(var(--lift) * var(--offset) + var(--lift) * -100%));opacity:0}:where([data-sonner-toast][data-removed="true"][data-front="false"][data-swipe-out="false"][data-expanded="false"]){--y: translateY(40%);opacity:0;transition:transform .5s,opacity .2s}:where([data-sonner-toast][data-removed="true"][data-front="false"]):before{height:calc(var(--initial-height) + 20%)}[data-sonner-toast][data-swiping=true]{transform:var(--y) translateY(var(--swipe-amount-y, 0px)) translate(var(--swipe-amount-x, 0px));transition:none}[data-sonner-toast][data-swiped=true]{user-select:none}[data-sonner-toast][data-swipe-out=true][data-y-position=bottom],[data-sonner-toast][data-swipe-out=true][data-y-position=top]{animation-duration:.2s;animation-timing-function:ease-out;animation-fill-mode:forwards}[data-sonner-toast][data-swipe-out=true][data-swipe-direction=left]{animation-name:swipe-out-left}[data-sonner-toast][data-swipe-out=true][data-swipe-direction=right]{animation-name:swipe-out-right}[data-sonner-toast][data-swipe-out=true][data-swipe-direction=up]{animation-name:swipe-out-up}[data-sonner-toast][data-swipe-out=true][data-swipe-direction=down]{animation-name:swipe-out-down}@keyframes swipe-out-left{0%{transform:var(--y) translate(var(--swipe-amount-x));opacity:1}to{transform:var(--y) translate(calc(var(--swipe-amount-x) - 100%));opacity:0}}@keyframes swipe-out-right{0%{transform:var(--y) translate(var(--swipe-amount-x));opacity:1}to{transform:var(--y) translate(calc(var(--swipe-amount-x) + 100%));opacity:0}}@keyframes swipe-out-up{0%{transform:var(--y) translateY(var(--swipe-amount-y));opacity:1}to{transform:var(--y) translateY(calc(var(--swipe-amount-y) - 100%));opacity:0}}@keyframes swipe-out-down{0%{transform:var(--y) translateY(var(--swipe-amount-y));opacity:1}to{transform:var(--y) translateY(calc(var(--swipe-amount-y) + 100%));opacity:0}}@media (max-width: 600px){[data-sonner-toaster]{position:fixed;right:var(--mobile-offset-right);left:var(--mobile-offset-left);width:100%}[data-sonner-toaster][dir=rtl]{left:calc(var(--mobile-offset-left) * -1)}[data-sonner-toaster] [data-sonner-toast]{left:0;right:0;width:calc(100% - var(--mobile-offset-left) * 2)}[data-sonner-toaster][data-x-position=left]{left:var(--mobile-offset-left)}[data-sonner-toaster][data-y-position=bottom]{bottom:var(--mobile-offset-bottom)}[data-sonner-toaster][data-y-position=top]{top:var(--mobile-offset-top)}[data-sonner-toaster][data-x-position=center]{left:var(--mobile-offset-left);right:var(--mobile-offset-right);transform:none}}[data-sonner-toaster][data-theme=light]{--normal-bg: #fff;--normal-border: var(--gray4);--normal-text: var(--gray12);--success-bg: hsl(143, 85%, 96%);--success-border: hsl(145, 92%, 91%);--success-text: hsl(140, 100%, 27%);--info-bg: hsl(208, 100%, 97%);--info-border: hsl(221, 91%, 91%);--info-text: hsl(210, 92%, 45%);--warning-bg: hsl(49, 100%, 97%);--warning-border: hsl(49, 91%, 91%);--warning-text: hsl(31, 92%, 45%);--error-bg: hsl(359, 100%, 97%);--error-border: hsl(359, 100%, 94%);--error-text: hsl(360, 100%, 45%)}[data-sonner-toaster][data-theme=light] [data-sonner-toast][data-invert=true]{--normal-bg: #000;--normal-border: hsl(0, 0%, 20%);--normal-text: var(--gray1)}[data-sonner-toaster][data-theme=dark] [data-sonner-toast][data-invert=true]{--normal-bg: #fff;--normal-border: var(--gray3);--normal-text: var(--gray12)}[data-sonner-toaster][data-theme=dark]{--normal-bg: #000;--normal-bg-hover: hsl(0, 0%, 12%);--normal-border: hsl(0, 0%, 20%);--normal-border-hover: hsl(0, 0%, 25%);--normal-text: var(--gray1);--success-bg: hsl(150, 100%, 6%);--success-border: hsl(147, 100%, 12%);--success-text: hsl(150, 86%, 65%);--info-bg: hsl(215, 100%, 6%);--info-border: hsl(223, 100%, 12%);--info-text: hsl(216, 87%, 65%);--warning-bg: hsl(64, 100%, 6%);--warning-border: hsl(60, 100%, 12%);--warning-text: hsl(46, 87%, 65%);--error-bg: hsl(358, 76%, 10%);--error-border: hsl(357, 89%, 16%);--error-text: hsl(358, 100%, 81%)}[data-sonner-toaster][data-theme=dark] [data-sonner-toast] [data-close-button]{background:var(--normal-bg);border-color:var(--normal-border);color:var(--normal-text)}[data-sonner-toaster][data-theme=dark] [data-sonner-toast] [data-close-button]:hover{background:var(--normal-bg-hover);border-color:var(--normal-border-hover)}[data-rich-colors=true][data-sonner-toast][data-type=success],[data-rich-colors=true][data-sonner-toast][data-type=success] [data-close-button]{background:var(--success-bg);border-color:var(--success-border);color:var(--success-text)}[data-rich-colors=true][data-sonner-toast][data-type=info],[data-rich-colors=true][data-sonner-toast][data-type=info] [data-close-button]{background:var(--info-bg);border-color:var(--info-border);color:var(--info-text)}[data-rich-colors=true][data-sonner-toast][data-type=warning],[data-rich-colors=true][data-sonner-toast][data-type=warning] [data-close-button]{background:var(--warning-bg);border-color:var(--warning-border);color:var(--warning-text)}[data-rich-colors=true][data-sonner-toast][data-type=error],[data-rich-colors=true][data-sonner-toast][data-type=error] [data-close-button]{background:var(--error-bg);border-color:var(--error-border);color:var(--error-text)}.sonner-loading-wrapper{--size: 16px;height:var(--size);width:var(--size);position:absolute;inset:0;z-index:10}.sonner-loading-wrapper[data-visible=false]{transform-origin:center;animation:sonner-fade-out .2s ease forwards}.sonner-spinner{position:relative;top:50%;left:50%;height:var(--size);width:var(--size)}.sonner-loading-bar{animation:sonner-spin 1.2s linear infinite;background:var(--gray11);border-radius:6px;height:8%;left:-10%;position:absolute;top:-3.9%;width:24%}.sonner-loading-bar:nth-child(1){animation-delay:-1.2s;transform:rotate(.0001deg) translate(146%)}.sonner-loading-bar:nth-child(2){animation-delay:-1.1s;transform:rotate(30deg) translate(146%)}.sonner-loading-bar:nth-child(3){animation-delay:-1s;transform:rotate(60deg) translate(146%)}.sonner-loading-bar:nth-child(4){animation-delay:-.9s;transform:rotate(90deg) translate(146%)}.sonner-loading-bar:nth-child(5){animation-delay:-.8s;transform:rotate(120deg) translate(146%)}.sonner-loading-bar:nth-child(6){animation-delay:-.7s;transform:rotate(150deg) translate(146%)}.sonner-loading-bar:nth-child(7){animation-delay:-.6s;transform:rotate(180deg) translate(146%)}.sonner-loading-bar:nth-child(8){animation-delay:-.5s;transform:rotate(210deg) translate(146%)}.sonner-loading-bar:nth-child(9){animation-delay:-.4s;transform:rotate(240deg) translate(146%)}.sonner-loading-bar:nth-child(10){animation-delay:-.3s;transform:rotate(270deg) translate(146%)}.sonner-loading-bar:nth-child(11){animation-delay:-.2s;transform:rotate(300deg) translate(146%)}.sonner-loading-bar:nth-child(12){animation-delay:-.1s;transform:rotate(330deg) translate(146%)}@keyframes sonner-fade-in{0%{opacity:0;transform:scale(.8)}to{opacity:1;transform:scale(1)}}@keyframes sonner-fade-out{0%{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(.8)}}@keyframes sonner-spin{0%{opacity:1}to{opacity:.15}}@media (prefers-reduced-motion){[data-sonner-toast],[data-sonner-toast]>*,.sonner-loading-bar{transition:none!important;animation:none!important}}.sonner-loader{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);transform-origin:center;transition:opacity .2s,transform .2s}.sonner-loader[data-visible=false]{opacity:0;transform:scale(.8) translate(-50%,-50%)}\n';

function insertCSS(code: string): void {
  if (!code || typeof document === "undefined") return;
  const head = document.head || document.getElementsByTagName("head")[0];
  if (!head) return;
  const style = document.createElement("style");
  style.type = "text/css";
  head.appendChild(style);
  style.appendChild(document.createTextNode(code));
}

insertCSS(SONNER_CSS);

const bars = Array(12).fill(0);

const Loader = ({
  visible,
  className,
}: {
  visible: boolean;
  className?: string;
}) => {
  return (
    <div
      className={["sonner-loading-wrapper", className]
        .filter(Boolean)
        .join(" ")}
      data-visible={visible}
    >
      <div className="sonner-spinner">
        {bars.map((_, i) => (
          <div className="sonner-loading-bar" key={`spinner-bar-${i}`} />
        ))}
      </div>
    </div>
  );
};

const SuccessIcon = (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 20 20"
    fill="currentColor"
    height="20"
    width="20"
  >
    <path
      fillRule="evenodd"
      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.857-9.809a.75.75 0 00-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 10-1.06 1.061l2.5 2.5a.75.75 0 001.137-.089l4-5.5z"
      clipRule="evenodd"
    />
  </svg>
);

const WarningIcon = (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 24 24"
    fill="currentColor"
    height="20"
    width="20"
  >
    <path
      fillRule="evenodd"
      d="M9.401 3.003c1.155-2 4.043-2 5.197 0l7.355 12.748c1.154 2-.29 4.5-2.599 4.5H4.645c-2.309 0-3.752-2.5-2.598-4.5L9.4 3.003zM12 8.25a.75.75 0 01.75.75v3.75a.75.75 0 01-1.5 0V9a.75.75 0 01.75-.75zm0 8.25a.75.75 0 100-1.5.75.75 0 000 1.5z"
      clipRule="evenodd"
    />
  </svg>
);

const InfoIcon = (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 20 20"
    fill="currentColor"
    height="20"
    width="20"
  >
    <path
      fillRule="evenodd"
      d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a.75.75 0 000 1.5h.253a.25.25 0 01.244.304l-.459 2.066A1.75 1.75 0 0010.747 15H11a.75.75 0 000-1.5h-.253a.25.25 0 01-.244-.304l.459-2.066A1.75 1.75 0 009.253 9H9z"
      clipRule="evenodd"
    />
  </svg>
);

const ErrorIcon = (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 20 20"
    fill="currentColor"
    height="20"
    width="20"
  >
    <path
      fillRule="evenodd"
      d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-8-5a.75.75 0 01.75.75v4.5a.75.75 0 01-1.5 0v-4.5A.75.75 0 0110 5zm0 10a1 1 0 100-2 1 1 0 000 2z"
      clipRule="evenodd"
    />
  </svg>
);

const CloseIcon = (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

const getAsset = (type: ToastTypes | undefined): React.ReactElement | null => {
  switch (type) {
    case "success":
      return SuccessIcon;
    case "info":
      return InfoIcon;
    case "warning":
      return WarningIcon;
    case "error":
      return ErrorIcon;
    default:
      return null;
  }
};

const useIsDocumentHidden = () => {
  const [isDocumentHidden, setIsDocumentHidden] = React.useState(
    typeof document !== "undefined" ? document.hidden : false,
  );

  React.useEffect(() => {
    const callback = () => {
      setIsDocumentHidden(document.hidden);
    };
    document.addEventListener("visibilitychange", callback);
    return () => document.removeEventListener("visibilitychange", callback);
  }, []);

  return isDocumentHidden;
};

let toastsCounter = 1;

const isHttpResponse = (data: unknown): data is Response => {
  return (
    Boolean(data) &&
    typeof data === "object" &&
    data !== null &&
    "ok" in data &&
    typeof (data as { ok?: unknown }).ok === "boolean" &&
    "status" in data &&
    typeof (data as { status?: unknown }).status === "number"
  );
};

class Observer {
  subscribers: Array<(toast: ToastT | ToastToDismiss) => void>;
  toasts: Array<ToastT | ToastToDismiss>;
  dismissedToasts: Set<string | number | undefined>;

  constructor() {
    this.subscribers = [];
    this.toasts = [];
    this.dismissedToasts = new Set();
  }

  subscribe = (subscriber: (toast: ToastT | ToastToDismiss) => void) => {
    this.subscribers.push(subscriber);

    return () => {
      const index = this.subscribers.indexOf(subscriber);
      this.subscribers.splice(index, 1);
    };
  };

  publish = (data: ToastT) => {
    this.subscribers.forEach((subscriber) => subscriber(data));
  };

  addToast = (data: ToastT) => {
    this.publish(data);
    this.toasts = [...this.toasts, data];
  };

  create = (
    data: Omit<ExternalToast, "id"> & {
      id?: number | string | undefined;
      message?: titleT;
      type?: ToastTypes;
      promise?: PromiseT;
      jsx?: React.ReactElement;
    },
  ): string | number => {
    const { message, ...rest } = data;
    const id =
      typeof data?.id === "number" ||
      (typeof data?.id === "string" && data.id.length > 0)
        ? data.id
        : toastsCounter++;
    const alreadyExists = this.toasts.find((item) => item.id === id);
    const dismissible =
      data.dismissible === undefined ? true : data.dismissible;

    if (this.dismissedToasts.has(id)) {
      this.dismissedToasts.delete(id);
    }

    if (alreadyExists) {
      this.toasts = this.toasts.map((item) => {
        if (item.id === id) {
          this.publish({ ...item, ...data, id, title: message } as ToastT);
          return {
            ...item,
            ...data,
            id,
            dismissible,
            title: message,
          } as ToastT;
        }

        return item;
      });
    } else {
      this.addToast({ title: message, ...rest, dismissible, id } as ToastT);
    }

    return id;
  };

  dismiss = (id?: number | string): string | number => {
    this.dismissedToasts.add(id);

    if (!id) {
      this.toasts.forEach((item) => {
        this.subscribers.forEach((subscriber) =>
          subscriber({ id: item.id, dismiss: true }),
        );
      });
    }
    this.subscribers.forEach((subscriber) =>
      subscriber({ id: id as string | number, dismiss: true }),
    );
    return id as string | number;
  };

  message = (message: titleT | React.ReactNode, data?: ExternalToast) => {
    return this.create({ ...data, message });
  };

  error = (message: titleT | React.ReactNode, data?: ExternalToast) => {
    return this.create({ ...data, message, type: "error" });
  };

  success = (message: titleT | React.ReactNode, data?: ExternalToast) => {
    return this.create({ ...data, type: "success", message });
  };

  info = (message: titleT | React.ReactNode, data?: ExternalToast) => {
    return this.create({ ...data, type: "info", message });
  };

  warning = (message: titleT | React.ReactNode, data?: ExternalToast) => {
    return this.create({ ...data, type: "warning", message });
  };

  loading = (message: titleT | React.ReactNode, data?: ExternalToast) => {
    return this.create({ ...data, type: "loading", message });
  };

  promise = <ToastData,>(
    promise: PromiseT<ToastData>,
    data?: PromiseData<ToastData>,
  ):
    | (string & { unwrap: () => Promise<ToastData> })
    | (number & { unwrap: () => Promise<ToastData> })
    | { unwrap: () => Promise<ToastData> } => {
    if (!data) {
      return undefined as unknown as { unwrap: () => Promise<ToastData> };
    }

    let id: string | number | undefined = undefined;
    if (data.loading !== undefined) {
      id = this.create({
        ...data,
        promise,
        type: "loading",
        message: data.loading,
        description:
          typeof data.description !== "function" ? data.description : undefined,
      });
    }

    const p = promise instanceof Promise ? promise : promise();

    let shouldDismiss = id !== undefined;
    let result: ["resolve", ToastData] | ["reject", unknown];

    const originalPromise = p
      .then(async (response) => {
        result = ["resolve", response];
        const isReactElementResponse = React.isValidElement(response);
        if (isReactElementResponse) {
          shouldDismiss = false;
          this.create({ id, type: "default", message: response });
        } else if (isHttpResponse(response) && !response.ok) {
          shouldDismiss = false;
          const message =
            typeof data.error === "function"
              ? await data.error(`HTTP error! status: ${response.status}`)
              : data.error;
          const description =
            typeof data.description === "function"
              ? await data.description(`HTTP error! status: ${response.status}`)
              : data.description;
          this.create({ id, type: "error", message, description });
        } else if (data.success !== undefined) {
          shouldDismiss = false;
          const message =
            typeof data.success === "function"
              ? await data.success(response)
              : data.success;
          const description =
            typeof data.description === "function"
              ? await data.description(response)
              : data.description;
          this.create({ id, type: "success", message, description });
        }
      })
      .catch(async (error) => {
        result = ["reject", error];
        if (data.error !== undefined) {
          shouldDismiss = false;
          const message =
            typeof data.error === "function"
              ? await data.error(error)
              : data.error;
          const description =
            typeof data.description === "function"
              ? await data.description(error)
              : data.description;
          this.create({ id, type: "error", message, description });
        }
      })
      .finally(() => {
        if (shouldDismiss) {
          this.dismiss(id);
          id = undefined;
        }

        data.finally?.();
      });

    const unwrap = () =>
      new Promise<ToastData>((resolve, reject) =>
        originalPromise
          .then(() =>
            result[0] === "reject" ? reject(result[1]) : resolve(result[1]),
          )
          .catch(reject),
      );

    if (typeof id !== "string" && typeof id !== "number") {
      return { unwrap };
    }
    return Object.assign(id, { unwrap }) as
      | (string & { unwrap: () => Promise<ToastData> })
      | (number & { unwrap: () => Promise<ToastData> });
  };

  custom = (
    jsx: (id: number | string) => React.ReactElement,
    data?: ExternalToast,
  ) => {
    const id = data?.id || toastsCounter++;
    this.create({ jsx: jsx(id), id, ...data });
    return id;
  };

  getActiveToasts = () => {
    return this.toasts.filter((item) => !this.dismissedToasts.has(item.id));
  };
}

const ToastState = new Observer();

const toastFunction = (message: titleT, data?: ExternalToast) => {
  const id = data?.id || toastsCounter++;

  ToastState.addToast({
    title: message,
    ...data,
    id,
  });
  return id;
};

const getHistory = () => ToastState.toasts;
const getToasts = () => ToastState.getActiveToasts();

const toast = Object.assign(
  toastFunction,
  {
    success: ToastState.success,
    info: ToastState.info,
    warning: ToastState.warning,
    error: ToastState.error,
    custom: ToastState.custom,
    message: ToastState.message,
    promise: ToastState.promise,
    dismiss: ToastState.dismiss,
    loading: ToastState.loading,
  },
  { getHistory, getToasts },
);

const VISIBLE_TOASTS_AMOUNT = 3;
const VIEWPORT_OFFSET = "32px";
const MOBILE_VIEWPORT_OFFSET = "16px";
const TOAST_LIFETIME = 4000;
const TOAST_WIDTH = 356;
const GAP = 14;
const SWIPE_THRESHOLD = 20;
const TIME_BEFORE_UNMOUNT = 200;

function cn(...classes: (string | undefined)[]) {
  return classes.filter(Boolean).join(" ");
}

function getDefaultSwipeDirections(position: string): Array<SwipeDirection> {
  const [y, x] = position.split("-");
  const directions: Array<SwipeDirection> = [];

  if (y) {
    directions.push(y as SwipeDirection);
  }

  if (x) {
    directions.push(x as SwipeDirection);
  }

  return directions;
}

const Toast = (props: ToastProps) => {
  const {
    invert: ToasterInvert,
    toast: toastItem,
    unstyled,
    interacting,
    setHeights,
    visibleToasts,
    heights,
    index,
    toasts,
    expanded,
    removeToast,
    defaultRichColors,
    closeButton: closeButtonFromToaster,
    style,
    cancelButtonStyle,
    actionButtonStyle,
    className = "",
    descriptionClassName = "",
    duration: durationFromToaster,
    position,
    gap,
    loadingIcon: loadingIconProp,
    expandByDefault,
    classNames,
    icons,
    closeButtonAriaLabel = "Close toast",
    pauseWhenPageIsHidden,
  } = props;
  const swipeDirectionRef = React.useRef<"x" | "y" | null>(null);
  const [swipeOutDirection, setSwipeOutDirection] = React.useState<
    "left" | "right" | "up" | "down" | null
  >(null);
  const [mounted, setMounted] = React.useState(false);
  const [removed, setRemoved] = React.useState(false);
  const [swiping, setSwiping] = React.useState(false);
  const [swipeOut, setSwipeOut] = React.useState(false);
  const [isSwiped, setIsSwiped] = React.useState(false);
  const [offsetBeforeRemove, setOffsetBeforeRemove] = React.useState(0);
  const [initialHeight, setInitialHeight] = React.useState(0);
  const remainingTime = React.useRef(
    toastItem.duration || durationFromToaster || TOAST_LIFETIME,
  );
  const dragStartTime = React.useRef<Date | null>(null);
  const toastRef = React.useRef<HTMLLIElement>(null);
  const isFront = index === 0;
  const isVisible = index + 1 <= visibleToasts;
  const toastType = toastItem.type;
  const dismissible = toastItem.dismissible !== false;
  const toastClassname = toastItem.className || "";
  const toastDescriptionClassname = toastItem.descriptionClassName || "";
  const heightIndex = React.useMemo(
    () => heights.findIndex((height) => height.toastId === toastItem.id) || 0,
    [heights, toastItem.id],
  );
  const closeButton = React.useMemo(
    () => toastItem.closeButton ?? closeButtonFromToaster,
    [toastItem.closeButton, closeButtonFromToaster],
  );
  const duration = React.useMemo(
    () => toastItem.duration || durationFromToaster || TOAST_LIFETIME,
    [toastItem.duration, durationFromToaster],
  );
  const closeTimerStartTimeRef = React.useRef(0);
  const offset = React.useRef(0);
  const lastCloseTimerStartTimeRef = React.useRef(0);
  const pointerStartRef = React.useRef<PointerStartState | null>(null);
  const suppressedClickRef = React.useRef<HTMLButtonElement | null>(null);
  const suppressedClickTimerRef = React.useRef<number | null>(null);

  const resetSwipe = () => {
    pointerStartRef.current = null;
    swipeDirectionRef.current = null;
    dragStartTime.current = null;
    setSwiping(false);
    setIsSwiped(false);
    setSwipeOut(false);
    setSwipeOutDirection(null);
    toastRef.current?.style.setProperty("--swipe-amount-x", "0px");
    toastRef.current?.style.setProperty("--swipe-amount-y", "0px");
  };

  const suppressButtonClick = () => {
    const start = pointerStartRef.current;
    if (start?.dragged && start.button) {
      suppressedClickRef.current = start.button;
      if (suppressedClickTimerRef.current !== null) {
        window.clearTimeout(suppressedClickTimerRef.current);
      }
      suppressedClickTimerRef.current = window.setTimeout(() => {
        suppressedClickRef.current = null;
        suppressedClickTimerRef.current = null;
      }, 0);
    }
  };

  const [y, x] = position.split("-");
  const toastsHeightBefore = React.useMemo(() => {
    return heights.reduce((prev, curr, reducerIndex) => {
      if (reducerIndex >= heightIndex) {
        return prev;
      }

      return prev + curr.height;
    }, 0);
  }, [heights, heightIndex]);
  const isDocumentHidden = useIsDocumentHidden();

  const invert = toastItem.invert || ToasterInvert;
  const disabled = toastType === "loading";

  // oxlint-disable-next-line react/refs react/exhaustive-deps
  offset.current = React.useMemo(
    () => heightIndex * gap + toastsHeightBefore,
    // oxlint-disable-next-line react/exhaustive-deps
    [heightIndex, toastsHeightBefore],
  );

  React.useEffect(() => {
    remainingTime.current = duration;
  }, [duration]);

  React.useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    setMounted(true);
  }, []);

  React.useEffect(() => {
    return () => {
      if (suppressedClickTimerRef.current !== null) {
        window.clearTimeout(suppressedClickTimerRef.current);
        suppressedClickTimerRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    const toastNode = toastRef.current;
    if (toastNode) {
      const height = toastNode.getBoundingClientRect().height;
      // oxlint-disable-next-line react/set-state-in-effect
      setInitialHeight(height);
      setHeights((h) => [
        { toastId: toastItem.id, height, position: toastItem.position },
        ...h,
      ]);
      return () =>
        setHeights((h) => h.filter((item) => item.toastId !== toastItem.id));
    }
    // oxlint-disable-next-line react/exhaustive-deps
  }, [setHeights, toastItem.id]);

  React.useLayoutEffect(() => {
    if (!mounted) return;
    const toastNode = toastRef.current;
    if (!toastNode) return;
    const originalHeight = toastNode.style.height;
    toastNode.style.height = "auto";
    const newHeight = toastNode.getBoundingClientRect().height;
    toastNode.style.height = originalHeight;

    setInitialHeight(newHeight);

    setHeights((h) => {
      const alreadyExists = h.find((height) => height.toastId === toastItem.id);
      if (!alreadyExists) {
        return [
          {
            toastId: toastItem.id,
            height: newHeight,
            position: toastItem.position,
          },
          ...h,
        ];
      }
      return h.map((height) =>
        height.toastId === toastItem.id
          ? { ...height, height: newHeight }
          : height,
      );
    });
    // oxlint-disable-next-line react/exhaustive-deps
  }, [
    mounted,
    toastItem.title,
    toastItem.description,
    setHeights,
    toastItem.id,
  ]);

  const deleteToast = React.useCallback(() => {
    setRemoved(true);
    setOffsetBeforeRemove(offset.current);
    setHeights((h) => h.filter((height) => height.toastId !== toastItem.id));

    setTimeout(() => {
      removeToast(toastItem);
    }, TIME_BEFORE_UNMOUNT);
  }, [toastItem, removeToast, setHeights, offset]);

  React.useEffect(() => {
    if (
      (toastItem.promise && toastType === "loading") ||
      toastItem.duration === Infinity ||
      toastItem.type === "loading"
    ) {
      return;
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const pauseTimer = () => {
      if (lastCloseTimerStartTimeRef.current < closeTimerStartTimeRef.current) {
        const elapsedTime =
          new Date().getTime() - closeTimerStartTimeRef.current;
        remainingTime.current = remainingTime.current - elapsedTime;
      }

      lastCloseTimerStartTimeRef.current = new Date().getTime();
    };

    const startTimer = () => {
      if (remainingTime.current === Infinity) return;

      closeTimerStartTimeRef.current = new Date().getTime();

      timeoutId = setTimeout(() => {
        toastItem.onAutoClose?.(toastItem);
        deleteToast();
      }, remainingTime.current);
    };

    if (
      expanded ||
      interacting ||
      (pauseWhenPageIsHidden && isDocumentHidden)
    ) {
      pauseTimer();
    } else {
      startTimer();
    }

    return () => clearTimeout(timeoutId);
  }, [
    expanded,
    interacting,
    toastItem,
    toastType,
    pauseWhenPageIsHidden,
    isDocumentHidden,
    deleteToast,
  ]);

  React.useEffect(() => {
    if (toastItem.delete) {
      // oxlint-disable-next-line react/set-state-in-effect
      deleteToast();
    }
  }, [deleteToast, toastItem.delete]);

  function getLoadingIcon() {
    if (icons?.loading) {
      return (
        <div
          className={cn(
            classNames?.loader,
            toastItem?.classNames?.loader,
            "sonner-loader",
          )}
          data-visible={toastType === "loading"}
        >
          {icons.loading}
        </div>
      );
    }

    if (loadingIconProp) {
      return (
        <div
          className={cn(
            classNames?.loader,
            toastItem?.classNames?.loader,
            "sonner-loader",
          )}
          data-visible={toastType === "loading"}
        >
          {loadingIconProp}
        </div>
      );
    }

    return (
      <Loader
        className={cn(classNames?.loader, toastItem?.classNames?.loader)}
        visible={toastType === "loading"}
      />
    );
  }

  const toastTypeClassName = toastType
    ? (classNames as Record<string, string | undefined> | undefined)?.[
        toastType
      ]
    : undefined;
  const itemTypeClassName = toastType
    ? (
        toastItem?.classNames as Record<string, string | undefined> | undefined
      )?.[toastType]
    : undefined;
  const iconForType = toastType
    ? (icons as Record<string, React.ReactNode> | undefined)?.[toastType]
    : undefined;

  return (
    <li
      tabIndex={0}
      ref={toastRef}
      className={cn(
        className,
        toastClassname,
        classNames?.toast,
        toastItem?.classNames?.toast,
        classNames?.default,
        toastTypeClassName,
        itemTypeClassName,
      )}
      data-sonner-toast=""
      data-rich-colors={toastItem.richColors ?? defaultRichColors}
      data-styled={!Boolean(toastItem.jsx || toastItem.unstyled || unstyled)}
      data-mounted={mounted}
      data-promise={Boolean(toastItem.promise)}
      data-swiped={isSwiped}
      data-removed={removed}
      data-visible={isVisible}
      data-y-position={y}
      data-x-position={x}
      data-index={index}
      data-front={isFront}
      data-swiping={swiping}
      data-dismissible={dismissible}
      data-type={toastType}
      data-invert={invert}
      data-swipe-out={swipeOut}
      data-swipe-direction={swipeOutDirection}
      data-expanded={Boolean(expanded || (expandByDefault && mounted))}
      style={
        {
          "--index": index,
          "--toasts-before": index,
          "--z-index": toasts.length - index,
          // oxlint-disable-next-line react/refs
          "--offset": `${removed ? offsetBeforeRemove : offset.current}px`,
          "--initial-height": expandByDefault ? "auto" : `${initialHeight}px`,
          ...style,
          ...toastItem.style,
        } as React.CSSProperties
      }
      onClickCapture={(event) => {
        const suppressed = suppressedClickRef.current;
        if (
          suppressed &&
          event.target instanceof Node &&
          suppressed.contains(event.target)
        ) {
          suppressedClickRef.current = null;
          if (suppressedClickTimerRef.current !== null) {
            window.clearTimeout(suppressedClickTimerRef.current);
            suppressedClickTimerRef.current = null;
          }
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onDragEnd={resetSwipe}
      onPointerDown={(event) => {
        if (disabled || !dismissible) return;
        const target = event.target;
        const button =
          target instanceof Element ? target.closest("button") : null;
        if (button && event.pointerType !== "touch") return;
        resetSwipe();
        dragStartTime.current = new Date();
        setOffsetBeforeRemove(offset.current);
        event.currentTarget.setPointerCapture(event.pointerId);
        setSwiping(true);
        pointerStartRef.current = {
          button,
          dragged: false,
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
        };
      }}
      onPointerUp={(event) => {
        if (swipeOut || !dismissible) return;
        const start = pointerStartRef.current;
        if (!start || start.pointerId !== event.pointerId) return;
        suppressButtonClick();
        const swipeAmountX = Number(
          toastRef.current?.style
            .getPropertyValue("--swipe-amount-x")
            .replace("px", "") || 0,
        );
        const swipeAmountY = Number(
          toastRef.current?.style
            .getPropertyValue("--swipe-amount-y")
            .replace("px", "") || 0,
        );
        const dragStart = dragStartTime.current?.getTime();
        const timeTaken =
          dragStart !== undefined
            ? new Date().getTime() - dragStart
            : Number.NaN;
        const swipeAmount =
          swipeDirectionRef.current === "x" ? swipeAmountX : swipeAmountY;
        const velocity = Math.abs(swipeAmount) / timeTaken;

        if (Math.abs(swipeAmount) >= SWIPE_THRESHOLD || velocity > 0.11) {
          setOffsetBeforeRemove(offset.current);
          toastItem.onDismiss?.(toastItem);

          if (swipeDirectionRef.current === "x") {
            setSwipeOutDirection(swipeAmountX > 0 ? "right" : "left");
          } else {
            setSwipeOutDirection(swipeAmountY > 0 ? "down" : "up");
          }

          pointerStartRef.current = null;
          swipeDirectionRef.current = null;
          dragStartTime.current = null;
          deleteToast();
          setSwipeOut(true);
          setIsSwiped(false);
          return;
        }

        resetSwipe();
      }}
      onPointerCancel={(event) => {
        const start = pointerStartRef.current;
        if (start && start.pointerId === event.pointerId) {
          resetSwipe();
        }
      }}
      onLostPointerCapture={(event) => {
        const start = pointerStartRef.current;
        if (start && start.pointerId === event.pointerId) {
          resetSwipe();
        }
      }}
      onPointerMove={(event) => {
        const start = pointerStartRef.current;
        if (
          !start ||
          start.pointerId !== event.pointerId ||
          !dismissible ||
          (window.getSelection()?.toString().length ?? 0) > 0
        ) {
          return;
        }

        const yDelta = event.clientY - start.y;
        const xDelta = event.clientX - start.x;
        const swipeDirections =
          props.swipeDirections ?? getDefaultSwipeDirections(position);

        if (start.button && Math.max(Math.abs(xDelta), Math.abs(yDelta)) > 4) {
          start.dragged = true;
          event.preventDefault();
        }

        if (
          swipeDirectionRef.current === null &&
          (Math.abs(xDelta) > 1 || Math.abs(yDelta) > 1)
        ) {
          swipeDirectionRef.current =
            Math.abs(xDelta) > Math.abs(yDelta) ? "x" : "y";
        }

        const swipeAmount = { x: 0, y: 0 };

        if (swipeDirectionRef.current === "y") {
          if (
            swipeDirections.includes("top") ||
            swipeDirections.includes("bottom")
          ) {
            if (swipeDirections.includes("top") && yDelta < 0) {
              swipeAmount.y = yDelta;
            } else if (swipeDirections.includes("bottom") && yDelta > 0) {
              swipeAmount.y = yDelta;
            }
          }
        } else if (swipeDirectionRef.current === "x") {
          if (
            swipeDirections.includes("left") ||
            swipeDirections.includes("right")
          ) {
            if (swipeDirections.includes("left") && xDelta < 0) {
              swipeAmount.x = xDelta;
            } else if (swipeDirections.includes("right") && xDelta > 0) {
              swipeAmount.x = xDelta;
            }
          }
        }

        if (Math.abs(swipeAmount.x) > 0 || Math.abs(swipeAmount.y) > 0) {
          setIsSwiped(true);
        }

        toastRef.current?.style.setProperty(
          "--swipe-amount-x",
          `${swipeAmount.x}px`,
        );
        toastRef.current?.style.setProperty(
          "--swipe-amount-y",
          `${swipeAmount.y}px`,
        );
      }}
    >
      {closeButton && !toastItem.jsx ? (
        <button
          aria-label={closeButtonAriaLabel}
          data-disabled={disabled}
          data-close-button
          onClick={
            disabled || !dismissible
              ? () => {}
              : () => {
                  deleteToast();
                  toastItem.onDismiss?.(toastItem);
                }
          }
          className={cn(
            classNames?.closeButton,
            toastItem?.classNames?.closeButton,
          )}
        >
          {icons?.close ?? CloseIcon}
        </button>
      ) : null}
      {toastItem.jsx || isValidElement(toastItem.title) ? (
        toastItem.jsx ? (
          toastItem.jsx
        ) : typeof toastItem.title === "function" ? (
          toastItem.title()
        ) : (
          toastItem.title
        )
      ) : (
        <>
          {toastType || toastItem.icon || toastItem.promise ? (
            <div
              data-icon=""
              className={cn(classNames?.icon, toastItem?.classNames?.icon)}
            >
              {toastItem.promise ||
              (toastItem.type === "loading" && !toastItem.icon)
                ? toastItem.icon || getLoadingIcon()
                : null}
              {toastItem.type !== "loading"
                ? toastItem.icon || iconForType || getAsset(toastType)
                : null}
            </div>
          ) : null}

          <div
            data-content=""
            className={cn(classNames?.content, toastItem?.classNames?.content)}
          >
            <div
              data-title=""
              className={cn(classNames?.title, toastItem?.classNames?.title)}
            >
              {typeof toastItem.title === "function"
                ? toastItem.title()
                : toastItem.title}
            </div>
            {toastItem.description ? (
              <div
                data-description=""
                className={cn(
                  descriptionClassName,
                  toastDescriptionClassname,
                  classNames?.description,
                  toastItem?.classNames?.description,
                )}
              >
                {typeof toastItem.description === "function"
                  ? toastItem.description()
                  : toastItem.description}
              </div>
            ) : null}
          </div>
          {isValidElement(toastItem.cancel) ? (
            toastItem.cancel
          ) : toastItem.cancel && isAction(toastItem.cancel) ? (
            <button
              data-button
              data-cancel
              style={toastItem.cancelButtonStyle || cancelButtonStyle}
              onClick={(event) => {
                if (!isAction(toastItem.cancel)) return;
                if (!dismissible) return;
                toastItem.cancel.onClick?.(event);
                deleteToast();
              }}
              className={cn(
                classNames?.cancelButton,
                toastItem?.classNames?.cancelButton,
              )}
            >
              {toastItem.cancel.label}
            </button>
          ) : null}
          {isValidElement(toastItem.action) ? (
            toastItem.action
          ) : toastItem.action && isAction(toastItem.action) ? (
            <button
              data-button
              data-action
              style={toastItem.actionButtonStyle || actionButtonStyle}
              onClick={(event) => {
                if (!isAction(toastItem.action)) return;
                toastItem.action.onClick?.(event);
                if (event.defaultPrevented) return;
                deleteToast();
              }}
              className={cn(
                classNames?.actionButton,
                toastItem?.classNames?.actionButton,
              )}
            >
              {toastItem.action.label}
            </button>
          ) : null}
        </>
      )}
    </li>
  );
};

function getDocumentDirection(): ToasterProps["dir"] {
  if (typeof window === "undefined") return "ltr";
  if (typeof document === "undefined") return "ltr";

  const dirAttribute = document.documentElement.getAttribute("dir");

  if (dirAttribute === "auto" || !dirAttribute) {
    return window.getComputedStyle(document.documentElement)
      .direction as ToasterProps["dir"];
  }

  return dirAttribute as ToasterProps["dir"];
}

function assignOffset(
  defaultOffset: ToasterProps["offset"],
  mobileOffset: ToasterProps["mobileOffset"],
): React.CSSProperties {
  const styles: Record<string, string> = {};

  [defaultOffset, mobileOffset].forEach((offset, index) => {
    const isMobile = index === 1;
    const prefix = isMobile ? "--mobile-offset" : "--offset";
    const defaultValue = isMobile ? MOBILE_VIEWPORT_OFFSET : VIEWPORT_OFFSET;

    function assignAll(value: string | number) {
      (["top", "right", "bottom", "left"] as const).forEach((key) => {
        styles[`${prefix}-${key}`] =
          typeof value === "number" ? `${value}px` : value;
      });
    }

    if (typeof offset === "number" || typeof offset === "string") {
      assignAll(offset);
    } else if (typeof offset === "object" && offset !== null) {
      (["top", "right", "bottom", "left"] as const).forEach((key) => {
        const value = offset[key];
        if (value === undefined) {
          styles[`${prefix}-${key}`] = defaultValue;
        } else {
          styles[`${prefix}-${key}`] =
            typeof value === "number" ? `${value}px` : value;
        }
      });
    } else {
      assignAll(defaultValue);
    }
  });

  return styles as React.CSSProperties;
}

function useSonner(): { toasts: ToastT[] } {
  const [activeToasts, setActiveToasts] = React.useState<ToastT[]>([]);

  React.useEffect(() => {
    return ToastState.subscribe((incoming) => {
      if ((incoming as ToastToDismiss).dismiss) {
        setTimeout(() => {
          ReactDOM.flushSync(() => {
            setActiveToasts((toasts) =>
              toasts.filter((t) => t.id !== incoming.id),
            );
          });
        });
        return;
      }

      setTimeout(() => {
        ReactDOM.flushSync(() => {
          setActiveToasts((toasts) => {
            const indexOfExistingToast = toasts.findIndex(
              (t) => t.id === incoming.id,
            );

            if (indexOfExistingToast !== -1) {
              return [
                ...toasts.slice(0, indexOfExistingToast),
                { ...toasts[indexOfExistingToast], ...(incoming as ToastT) },
                ...toasts.slice(indexOfExistingToast + 1),
              ];
            }

            return [incoming as ToastT, ...toasts];
          });
        });
      });
    });
  }, []);

  return {
    toasts: activeToasts,
  };
}

const Toaster: React.ForwardRefExoticComponent<
  ToasterProps & React.RefAttributes<HTMLElement>
> = forwardRef<HTMLElement, ToasterProps>(function Toaster(props, ref) {
  const {
    invert,
    position = "bottom-right",
    hotkey = ["altKey", "KeyT"],
    expand,
    closeButton,
    className,
    offset,
    mobileOffset,
    theme = "light",
    richColors,
    duration,
    style,
    visibleToasts = VISIBLE_TOASTS_AMOUNT,
    toastOptions,
    dir = getDocumentDirection(),
    gap = GAP,
    loadingIcon,
    icons,
    containerAriaLabel = "Notifications",
    pauseWhenPageIsHidden,
  } = props;
  const [toasts, setToasts] = React.useState<ToastT[]>([]);
  const possiblePositions = React.useMemo(() => {
    return Array.from(
      new Set(
        [position].concat(
          toasts
            .filter((item): item is ToastT & { position: Position } =>
              Boolean(item.position),
            )
            .map((item) => item.position),
        ),
      ),
    );
  }, [toasts, position]);
  const [heights, setHeights] = React.useState<HeightT[]>([]);
  const [expanded, setExpanded] = React.useState(false);
  const [interacting, setInteracting] = React.useState(false);
  const [actualTheme, setActualTheme] = React.useState(
    theme !== "system"
      ? theme
      : typeof window !== "undefined"
        ? window.matchMedia &&
          window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : "light",
  );

  const listRef = React.useRef<HTMLOListElement>(null);
  const hotkeyLabel = hotkey
    .join("+")
    .replace(/Key/g, "")
    .replace(/Digit/g, "");
  const lastFocusedElementRef = React.useRef<HTMLElement | null>(null);
  const isFocusWithinRef = React.useRef(false);

  const removeToast = React.useCallback((toastToRemove: ToastT) => {
    setToasts((current) => {
      if (!current.find((item) => item.id === toastToRemove.id)?.delete) {
        ToastState.dismiss(toastToRemove.id);
      }

      return current.filter(({ id }) => id !== toastToRemove.id);
    });
  }, []);

  React.useEffect(() => {
    return ToastState.subscribe((incoming) => {
      if ((incoming as ToastToDismiss).dismiss) {
        setToasts((current) =>
          current.map((t) =>
            t.id === incoming.id ? { ...t, delete: true } : t,
          ),
        );
        return;
      }

      setTimeout(() => {
        ReactDOM.flushSync(() => {
          setToasts((current) => {
            const indexOfExistingToast = current.findIndex(
              (t) => t.id === incoming.id,
            );

            if (indexOfExistingToast !== -1) {
              return [
                ...current.slice(0, indexOfExistingToast),
                { ...current[indexOfExistingToast], ...(incoming as ToastT) },
                ...current.slice(indexOfExistingToast + 1),
              ];
            }

            return [incoming as ToastT, ...current];
          });
        });
      });
    });
  }, []);

  React.useEffect(() => {
    if (theme !== "system") {
      // oxlint-disable-next-line react/set-state-in-effect
      setActualTheme(theme);
      return;
    }

    if (typeof window === "undefined") return;

    if (
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    ) {
      setActualTheme("dark");
    } else {
      setActualTheme("light");
    }

    if (!window.matchMedia) return;
    const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = ({ matches }: MediaQueryListEvent) => {
      setActualTheme(matches ? "dark" : "light");
    };

    try {
      darkMediaQuery.addEventListener("change", onChange);
      return () => darkMediaQuery.removeEventListener("change", onChange);
    } catch {
      const legacyListener = ({ matches }: MediaQueryListEvent) => {
        try {
          setActualTheme(matches ? "dark" : "light");
        } catch (error) {
          console.error(error);
        }
      };
      darkMediaQuery.addListener(legacyListener);
      return () => darkMediaQuery.removeListener(legacyListener);
    }
  }, [theme]);

  React.useEffect(() => {
    if (toasts.length <= 1) {
      // oxlint-disable-next-line react/set-state-in-effect
      setExpanded(false);
    }
  }, [toasts]);

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const isHotkeyPressed = hotkey.every(
        (key) =>
          (event as unknown as Record<string, unknown>)[key] ||
          event.code === key,
      );

      if (isHotkeyPressed) {
        setExpanded(true);
        listRef.current?.focus();
      }

      if (
        event.code === "Escape" &&
        (document.activeElement === listRef.current ||
          listRef.current?.contains(document.activeElement))
      ) {
        setExpanded(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown);

    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [hotkey]);

  React.useEffect(() => {
    if (listRef.current) {
      return () => {
        if (lastFocusedElementRef.current) {
          lastFocusedElementRef.current.focus({ preventScroll: true });
          lastFocusedElementRef.current = null;
          isFocusWithinRef.current = false;
        }
      };
    }
    // oxlint-disable-next-line react/exhaustive-deps
  }, [listRef.current]);

  return (
    <section
      ref={ref}
      aria-label={`${containerAriaLabel} ${hotkeyLabel}`}
      tabIndex={-1}
      aria-live="polite"
      aria-relevant="additions text"
      aria-atomic="false"
      suppressHydrationWarning
    >
      {possiblePositions.map((pos, posIndex) => {
        const [y, x] = pos.split("-");

        if (!toasts.length) return null;

        return (
          <ol
            key={pos}
            dir={dir === "auto" ? getDocumentDirection() : dir}
            tabIndex={-1}
            ref={listRef}
            className={className}
            data-sonner-toaster
            data-theme={actualTheme}
            data-y-position={y}
            data-lifted={expanded && toasts.length > 1 && !expand}
            data-x-position={x}
            style={
              {
                "--front-toast-height": `${heights[0]?.height || 0}px`,
                "--width": `${TOAST_WIDTH}px`,
                "--gap": `${gap}px`,
                ...style,
                ...assignOffset(offset, mobileOffset),
              } as React.CSSProperties
            }
            onBlur={(event) => {
              if (
                isFocusWithinRef.current &&
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                isFocusWithinRef.current = false;
                if (lastFocusedElementRef.current) {
                  lastFocusedElementRef.current.focus({ preventScroll: true });
                  lastFocusedElementRef.current = null;
                }
              }
            }}
            onFocus={(event) => {
              const isNotDismissible =
                event.target instanceof HTMLElement &&
                event.target.dataset.dismissible === "false";

              if (isNotDismissible) return;

              if (!isFocusWithinRef.current) {
                isFocusWithinRef.current = true;
                lastFocusedElementRef.current =
                  event.relatedTarget as HTMLElement | null;
              }
            }}
            onMouseEnter={() => setExpanded(true)}
            onMouseMove={() => setExpanded(true)}
            onMouseLeave={() => {
              if (!interacting) {
                setExpanded(false);
              }
            }}
            onDragEnd={() => {
              setExpanded(false);
              setInteracting(false);
            }}
            onPointerDown={(event) => {
              const isNotDismissible =
                event.target instanceof HTMLElement &&
                event.target.dataset.dismissible === "false";

              if (isNotDismissible) return;
              setInteracting(true);
            }}
            onPointerUp={() => setInteracting(false)}
            onPointerCancel={() => setInteracting(false)}
            onLostPointerCapture={() => setInteracting(false)}
          >
            {toasts
              .filter(
                (item) =>
                  (!item.position && posIndex === 0) || item.position === pos,
              )
              .map((item, itemIndex) => (
                <Toast
                  key={item.id}
                  icons={icons}
                  index={itemIndex}
                  toast={item}
                  defaultRichColors={richColors}
                  duration={toastOptions?.duration ?? duration}
                  className={toastOptions?.className}
                  descriptionClassName={toastOptions?.descriptionClassName}
                  invert={invert}
                  visibleToasts={visibleToasts}
                  closeButton={toastOptions?.closeButton ?? closeButton}
                  interacting={interacting}
                  position={pos}
                  style={toastOptions?.style}
                  unstyled={toastOptions?.unstyled}
                  classNames={toastOptions?.classNames}
                  cancelButtonStyle={toastOptions?.cancelButtonStyle}
                  actionButtonStyle={toastOptions?.actionButtonStyle}
                  removeToast={removeToast}
                  toasts={toasts.filter(
                    (t) =>
                      (t.position ?? undefined) ===
                      (item.position ?? undefined),
                  )}
                  heights={heights.filter(
                    (h) =>
                      (h.position ?? undefined) ===
                      (item.position ?? undefined),
                  )}
                  setHeights={setHeights}
                  expandByDefault={expand}
                  gap={gap}
                  loadingIcon={loadingIcon}
                  expanded={expanded}
                  pauseWhenPageIsHidden={pauseWhenPageIsHidden}
                  swipeDirections={props.swipeDirections}
                />
              ))}
          </ol>
        );
      })}
    </section>
  );
});

export { toast, Toaster, useSonner };
export type {
  Action,
  ExternalToast,
  ToastClassnames,
  ToastT,
  ToastToDismiss,
  ToasterProps,
};
