import {Bell, Check, Megaphone, Send} from 'lucide-react';
import {type FormEvent, useCallback, useEffect, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {Field} from '../components/ui/Field';
import {apiRequest} from '../lib/api';
import {formatDateAr} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface CommunicationsViewProps {
  actor: SessionActor;
  onNotificationsChanged: () => void;
}

export function CommunicationsView({actor, onNotificationsChanged}: CommunicationsViewProps) {
  const [announcements, setAnnouncements] = useState<any[]>([]);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [academic, setAcademic] = useState<any | null>(null);
  const [guardians, setGuardians] = useState<any[]>([]);
  const [form, setForm] = useState({title: '', body: '', targetScope: 'all', targetId: ''});
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [markingId, setMarkingId] = useState<number | null>(null);

  const canManage = actor.permissions.includes('announcements.manage');
  const canAcademicView = actor.permissions.includes('academic.view');
  const canGuardiansView = actor.permissions.includes('guardians.view');

  const loadAll = useCallback(async () => {
    try {
      const [annRes, notRes, acadRes, guardRes] = await Promise.all([
        apiRequest<{announcements: any[]}>('/api/ops/announcements'),
        apiRequest<{notifications: any[]}>('/api/ops/notifications'),
        canManage && canAcademicView ? apiRequest('/api/academic/overview') : Promise.resolve(null),
        canManage && canGuardiansView
          ? apiRequest<{guardians: any[]}>('/api/students/guardians/all')
          : Promise.resolve({guardians: []}),
      ]);
      setAnnouncements(annRes.announcements);
      setNotifications(notRes.notifications);
      setAcademic(acadRes);
      setGuardians(guardRes.guardians);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل الإعلانات.')});
    }
  }, [canManage, canAcademicView, canGuardiansView]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handlePublish = async (e: FormEvent) => {
    e.preventDefault();
    setPublishing(true);
    setMessage(null);
    try {
      await apiRequest('/api/ops/announcements', {
        method: 'POST',
        body: {
          title: form.title,
          body: form.body,
          targetScope: form.targetScope,
          targetId: form.targetScope === 'all' ? null : Number(form.targetId),
        },
      });
      setForm({title: '', body: '', targetScope: 'all', targetId: ''});
      setMessage({type: 'ok', text: 'تم نشر الإعلان وإرسال إشعارات فورية للمستهدفين.'});
      await loadAll();
      onNotificationsChanged();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر نشر الإعلان.')});
    } finally {
      setPublishing(false);
    }
  };

  const markRead = async (id: number) => {
    setMarkingId(id);
    try {
      await apiRequest(`/api/ops/notifications/${id}/read`, {method: 'POST'});
      await loadAll();
      onNotificationsChanged();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحديث حالة الإشعار.')});
    } finally {
      setMarkingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      {canManage && (
        <form onSubmit={handlePublish} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
          <div className="flex items-center gap-2">
            <Megaphone className="h-5 w-5 text-teal-800" />
            <h2 className="font-display text-base font-bold text-slate-900">نشر إعلان أو تعميم موجه</h2>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="عنوان الإعلان" htmlFor="comm-title" required className="sm:col-span-2">
              <input
                id="comm-title"
                type="text"
                placeholder="مثال: موعد اجتماع أولياء الأمور"
                value={form.title}
                onChange={(e) => setForm({...form, title: e.target.value})}
                className={inputClasses(false)}
                required
              />
            </Field>
            <Field label="الفئة المستهدفة" htmlFor="comm-target-scope" required>
              <select
                id="comm-target-scope"
                value={form.targetScope}
                onChange={(e) => setForm({...form, targetScope: e.target.value, targetId: ''})}
                className={inputClasses(false)}
              >
                <option value="all">جميع أولياء الأمور</option>
                <option value="stage">مرحلة دراسية محددة</option>
                <option value="grade">صف دراسي محدد</option>
                <option value="class">فصل / شعبة محددة</option>
                <option value="guardian">ولي أمر محدد</option>
              </select>
            </Field>
          </div>

          {form.targetScope !== 'all' && (
            <Field label="تحديد الجهة المستهدفة" htmlFor="comm-target-id" required>
              <select
                id="comm-target-id"
                value={form.targetId}
                onChange={(e) => setForm({...form, targetId: e.target.value})}
                className={inputClasses(false)}
                required
              >
                <option value="">اختر الجهة المستهدفة...</option>
                {form.targetScope === 'stage' &&
                  (academic?.stages ?? []).map((s: any) => (
                    <option key={s.id} value={s.id}>
                      {s.name_ar}
                    </option>
                  ))}
                {form.targetScope === 'grade' &&
                  (academic?.grades ?? []).map((g: any) => (
                    <option key={g.id} value={g.id}>
                      {g.stage_name} — {g.name_ar}
                    </option>
                  ))}
                {form.targetScope === 'class' &&
                  (academic?.classes ?? []).map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.grade_name} — {c.name_ar}
                    </option>
                  ))}
                {form.targetScope === 'guardian' &&
                  guardians.map((g: any) => (
                    <option key={g.id} value={g.id}>
                      {g.full_name} ({g.phone})
                    </option>
                  ))}
              </select>
            </Field>
          )}

          <Field label="نص الإعلان أو التعميم" htmlFor="comm-body" required>
            <textarea
              id="comm-body"
              rows={3}
              placeholder="اكتب تفاصيل التعميم أو الإعلان بوضوح..."
              value={form.body}
              onChange={(e) => setForm({...form, body: e.target.value})}
              className="w-full rounded-xl border border-slate-300 bg-white p-3 text-sm focus:border-teal-800 focus:outline-none focus:ring-2 focus:ring-teal-800/15"
              required
            />
          </Field>
          <button
            type="submit"
            disabled={publishing}
            className={buttonClasses('primary', 'md')}
          >
            <Send className="h-4 w-4" />
            <span>{publishing ? 'جارٍ النشر والإرسال...' : 'نشر وإرسال الإشعارات'}</span>
          </button>
        </form>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-2xl border border-slate-200 bg-white p-5">
          <h3 className="font-display mb-3 text-base font-bold text-slate-900">سجل الإعلانات المنشورة</h3>
          {announcements.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">لا توجد إعلانات منشورة بعد.</p>
          ) : (
            <div className="space-y-3">
              {announcements.map((a) => (
                <div key={a.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">{a.title}</span>
                    <span className="font-mono-num text-xs text-slate-500">{formatDateAr(a.published_at)}</span>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-700">{a.body}</p>
                  <div className="mt-2 text-[11px] text-slate-500">
                    النطاق: {a.target_scope} • بواسطة: {a.published_by_name ?? 'الإدارة'}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="mb-3 flex items-center gap-2">
            <Bell className="h-5 w-5 text-teal-800" />
            <h3 className="font-display text-base font-bold text-slate-900">صندوق الإشعارات</h3>
          </div>
          {notifications.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">لا توجد إشعارات حالياً.</p>
          ) : (
            <div className="space-y-2.5">
              {notifications.map((n) => (
                <div
                  key={n.id}
                  className={`flex items-start justify-between gap-3 rounded-xl border p-3 ${
                    n.is_read ? 'border-slate-200 bg-white' : 'border-teal-300 bg-teal-50/60'
                  }`}
                >
                  <div>
                    <div className="text-sm font-bold text-slate-900">{n.title}</div>
                    <p className="mt-0.5 text-xs text-slate-600">{n.message}</p>
                    <div className="font-mono-num mt-1 text-[11px] text-slate-400">{formatDateAr(n.created_at)}</div>
                  </div>
                  {!n.is_read && (
                    <button
                      type="button"
                      disabled={markingId === n.id}
                      onClick={() => void markRead(n.id)}
                      className={buttonClasses('outlinePrimary', 'sm', 'shrink-0')}
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{markingId === n.id ? 'جارٍ التحديث...' : 'قرأت'}</span>
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

