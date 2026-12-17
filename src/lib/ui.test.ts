import assert from 'node:assert/strict';
import test from 'node:test';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage, validatePasswordPair} from './ui';

test('toUserFriendlyErrorMessage hides technical English errors and network stacks', () => {
  assert.equal(
    toUserFriendlyErrorMessage(new Error('Failed to fetch')),
    'تعذر الاتصال بخادم المدرسة. تحقق من اتصال الإنترنت ثم أعد المحاولة.',
  );
  assert.equal(
    toUserFriendlyErrorMessage(new Error('SyntaxError: Unexpected token < in JSON at position 0')),
    'تعذر إتمام العملية حالياً. يرجى المحاولة مرة أخرى.',
  );
  assert.equal(
    toUserFriendlyErrorMessage({status: 500, message: 'Internal Server Error: SQLSTATE 23505'}),
    'حدث خلل مؤقت في الخادم أثناء تنفيذ الطلب. يرجى المحاولة بعد قليل.',
  );
});

test('toUserFriendlyErrorMessage preserves clear Arabic server messages and strips trailing technical codes', () => {
  assert.equal(
    toUserFriendlyErrorMessage(new Error('لا يمكن اعتماد الدفعة قبل إكمال البيانات (SQLSTATE 23503)')),
    'لا يمكن اعتماد الدفعة قبل إكمال البيانات',
  );
  assert.equal(
    toUserFriendlyErrorMessage({status: 400, message: 'المبلغ المدفوع أقل من الحد الأدنى للقسط الأول.'}),
    'المبلغ المدفوع أقل من الحد الأدنى للقسط الأول.',
  );
});

test('validatePasswordPair returns specific field-level Arabic errors', () => {
  assert.deepEqual(validatePasswordPair('1234', '1234'), {
    password: 'كلمة المرور يجب ألا تقل عن 8 أحرف.',
  });
  assert.deepEqual(validatePasswordPair('password123', 'different123'), {
    confirmPassword: 'كلمتا المرور غير متطابقتين.',
  });
  assert.deepEqual(validatePasswordPair('password123', 'password123'), {});
});

test('buttonClasses enforces minimum 40px-44px touch targets and primary brand tone', () => {
  const sm = buttonClasses('secondary', 'sm');
  const lg = buttonClasses('primary', 'lg');
  assert.ok(sm.includes('min-h-[40px]'));
  assert.ok(lg.includes('min-h-[44px]'));
  assert.ok(lg.includes('bg-teal-900'));
  assert.ok(inputClasses(true).includes('border-rose-400'));
});
