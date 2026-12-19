import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';

export function useMobileDevice() {
  const [width, setWidth] = useState(() => window.innerWidth);
  const [height, setHeight] = useState(() => window.innerHeight);

  useEffect(() => {
    const root = document.getElementById('root');
    if (!root) return;

    const viewport = window.visualViewport;

    const updateViewport = () => {
      const doc = document.documentElement;

      if (!viewport) {
        doc.style.setProperty('--native-vv-height', `${window.innerHeight}px`);
        doc.style.setProperty('--native-vv-bottom', '0px');
        doc.style.setProperty('--native-keyboard-height', '0px');
        return;
      }

      const keyboardBottom = Math.max(
        0,
        window.innerHeight - viewport.height - viewport.offsetTop,
      );

      doc.style.setProperty('--native-vv-width', `${viewport.width}px`);
      doc.style.setProperty('--native-vv-height', `${viewport.height}px`);
      doc.style.setProperty('--native-vv-offset-top', `${viewport.offsetTop}px`);
      doc.style.setProperty('--native-vv-offset-left', `${viewport.offsetLeft}px`);
      doc.style.setProperty('--native-vv-bottom', `${keyboardBottom}px`);
      doc.style.setProperty('--native-keyboard-height', `${keyboardBottom}px`);
    };

    updateViewport();
    viewport?.addEventListener('resize', updateViewport);
    viewport?.addEventListener('scroll', updateViewport);

    const observer = new ResizeObserver((entries) => {
      const contentRect = entries[0]?.contentRect;
      if (!contentRect) return;

      setWidth((current) =>
        current === contentRect.width ? current : contentRect.width,
      );
      setHeight((current) =>
        current === contentRect.height ? current : contentRect.height,
      );
    });

    observer.observe(root);

    return () => {
      observer.disconnect();
      viewport?.removeEventListener('resize', updateViewport);
      viewport?.removeEventListener('scroll', updateViewport);
    };
  }, []);

  return {
    device: {
      geometry: {
        screen: { width, height },
        safeArea: { bottom: 0 },
      },
      platform: Capacitor.getPlatform(),
    },
  };
}

export function useKeyboard() {
  const hide = useCallback(() => {
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
    }
  }, []);

  return { hide };
}

export const KeyboardInput = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement>
>(function KeyboardInput({ className, ...props }, ref) {
  return (
    <input
      ref={ref}
      className={`native-keyboard-input${className ? ` ${className}` : ''}`}
      {...props}
    />
  );
});

export function MobileScroll({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={className} {...props}>
      {children}
    </div>
  );
}

interface BottomSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
}

export function BottomSheet({
  open,
  onOpenChange,
  title,
  description,
  children,
}: BottomSheetProps) {
  const { hide } = useKeyboard();
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    if (!open) hide();
  }, [open, hide]);

  useEffect(() => {
    if (!open || Capacitor.getPlatform() !== 'android') return;

    let cancelled = false;
    let listener: { remove: () => void } | null = null;

    const handleBackButton = () => {
      onOpenChangeRef.current(false);
      listener?.remove();
    };

    App.addListener('backButton', handleBackButton)
      .then((handle) => {
        if (cancelled) {
          handle.remove();
        } else {
          listener = handle;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      listener?.remove();
    };
  }, [open]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) hide();
      onOpenChangeRef.current(nextOpen);
    },
    [hide],
  );

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="sheet-overlay" />
        <Dialog.Content
          className="bottom-sheet"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <div className="sheet-handle" aria-hidden="true" />
          <div className="sheet-header">
            <Dialog.Title className="sheet-title">{title}</Dialog.Title>
            {description !== undefined ? (
              <Dialog.Description className="sheet-description">
                {description}
              </Dialog.Description>
            ) : null}
          </div>
          <div className="sheet-content">
            <div className="ty-sheet-scroll">{children}</div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
