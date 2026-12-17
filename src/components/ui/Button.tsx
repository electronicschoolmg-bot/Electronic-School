import type {ButtonHTMLAttributes, ReactNode} from 'react';
import {type ButtonSize, type ButtonVariant, buttonClasses} from '../../lib/ui';

interface ActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  loadingText?: string;
  children: ReactNode;
}

export function ActionButton({
  variant = 'primary',
  size = 'md',
  loading = false,
  loadingText,
  disabled,
  className = '',
  children,
  ...rest
}: ActionButtonProps) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={buttonClasses(variant, size, className)}
    >
      {loading && loadingText ? loadingText : children}
    </button>
  );
}
