import { forwardRef, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { cx } from '../../lib/cx';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
  mono?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, invalid, mono, ...rest },
  ref,
) {
  return <input ref={ref} className={cx('input', mono && 'mono', invalid && 'is-invalid', className)} {...rest} />;
});

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  mono?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { className, invalid, mono, ...rest },
  ref,
) {
  return <textarea ref={ref} className={cx('textarea', mono && 'mono', invalid && 'is-invalid', className)} {...rest} />;
});

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  wrapperClassName?: string;
  invalid?: boolean;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, wrapperClassName, invalid, children, ...rest },
  ref,
) {
  return (
    <span className={cx('select-wrap', wrapperClassName)}>
      <select ref={ref} className={cx('select', invalid && 'is-invalid', className)} {...rest}>
        {children}
      </select>
      <ChevronDown className="select-chevron" size={15} aria-hidden="true" />
    </span>
  );
});

export interface FieldProps {
  label?: ReactNode;
  htmlFor?: string;
  required?: boolean;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
  extra?: ReactNode;
}

export function Field({ label, htmlFor, required, hint, error, children, className, extra }: FieldProps) {
  return (
    <div className={cx('field', className)}>
      {(label || extra) && (
        <div className="field-head">
          {label && (
            <label className="field-label" htmlFor={htmlFor}>
              {label}
              {required && <span className="field-req">*</span>}
            </label>
          )}
          {extra && <div className="field-extra">{extra}</div>}
        </div>
      )}
      {children}
      {error ? <div className="field-error">{error}</div> : hint ? <div className="field-hint">{hint}</div> : null}
    </div>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  loading?: boolean;
  label?: string;
  id?: string;
  className?: string;
}

export function Switch({ checked, onChange, disabled, loading, label, id, className }: SwitchProps) {
  return (
    <button
      type="button"
      id={id}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      className={cx('switch', checked && 'is-on', className)}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <span className="switch-knob">{loading && <Loader2 size={9} className="spin" aria-hidden="true" />}</span>
    </button>
  );
}
