import type {DbClient} from './client.ts';

export async function seedBaselineConfig(db: DbClient): Promise<void> {
  await db.transaction(async (tx) => {
    // 1. Academic Year 2026-2027 starting 11 October 2026
    const existingYear = await tx.query<{id: number}>('SELECT id FROM academic_years WHERE name = $1', ['2026-2027']);
    let yearId: number;
    if (existingYear.rows.length > 0) {
      yearId = existingYear.rows[0].id;
    } else {
      const inserted = await tx.query<{id: number}>(
        `INSERT INTO academic_years (name, start_date, end_date, is_active, is_closed)
         VALUES ($1, $2, $3, TRUE, FALSE) RETURNING id`,
        ['2026-2027', '2026-10-11', '2027-06-30'],
      );
      yearId = inserted.rows[0].id;
    }

    // 2. Official School Identity Settings
    const existingSettings = await tx.query('SELECT id FROM school_settings WHERE id = 1');
    if (existingSettings.rows.length === 0) {
      await tx.query(
        `INSERT INTO school_settings (
          id, official_name_ar, institutional_identity_ar, english_name,
          responsible_person, website_url, telegram_bot_url, accreditation_text,
          slogans_json, default_currency, active_academic_year_id
        ) VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`,
        [
          'المدرسة الإلكترونية التعليمية',
          'مدارس ورياض كامبردج سيتي العالمية – القسم العربي (أونلاين)',
          'Cambridge City International Schools – Online Arabic Section',
          'أ. صلاح الدين',
          'https://electronic-school.pages.dev/',
          'https://t.me/CambridgeCityBot',
          'معتمدة من وزارة التربية والتعليم – الولاية الشمالية – دنقلا',
          JSON.stringify([
            'مدرستك... حيثما كنت.',
            'مدرسة بلا جدران.',
            'بعيد عن المدرسة... قريب من التعليم.',
          ]),
          'SDG',
          yearId,
        ],
      );
    }

    // 3. Educational Stages & Grades
    const stages: Array<{code: string; nameAr: string; order: number; grades: Array<{num: number; name: string; note: string}>}> = [
      {
        code: 'primary',
        nameAr: 'المرحلة الابتدائية',
        order: 1,
        grades: [
          {num: 1, name: 'الأول ابتدائي', note: 'المنهج السوداني الجديد + Jolly Phonics + نور البيان'},
          {num: 2, name: 'الثاني ابتدائي', note: 'المنهج السوداني الجديد + Jolly Phonics + نور البيان'},
          {num: 3, name: 'الثالث ابتدائي', note: 'المنهج السوداني الجديد + Jolly Phonics + نور البيان'},
          {num: 4, name: 'الرابع ابتدائي', note: 'المنهج السوداني الجديد'},
          {num: 5, name: 'الخامس ابتدائي', note: 'المنهج السوداني الجديد'},
          {num: 6, name: 'السادس ابتدائي', note: 'المنهج السوداني الجديد'},
        ],
      },
      {
        code: 'middle',
        nameAr: 'المرحلة المتوسطة',
        order: 2,
        grades: [
          {num: 1, name: 'الأول متوسط', note: 'المنهج السوداني الجديد'},
          {num: 2, name: 'الثاني متوسط', note: 'المنهج السوداني الجديد'},
          {num: 3, name: 'الثالث متوسط', note: 'المنهج السوداني الجديد'},
        ],
      },
      {
        code: 'secondary',
        nameAr: 'المرحلة الثانوية',
        order: 3,
        grades: [
          {num: 1, name: 'الأول ثانوي', note: 'المنهج السوداني الجديد'},
          {num: 2, name: 'الثاني ثانوي', note: 'المنهج السوداني الجديد'},
        ],
      },
    ];

    for (const s of stages) {
      await tx.query(
        `INSERT INTO educational_stages (code, name_ar, sort_order)
         VALUES ($1, $2, $3) ON CONFLICT (code) DO NOTHING`,
        [s.code, s.nameAr, s.order],
      );
      const st = await tx.query<{id: number}>('SELECT id FROM educational_stages WHERE code = $1', [s.code]);
      const stageId = st.rows[0].id;

      for (const g of s.grades) {
        await tx.query(
          `INSERT INTO grades (stage_id, grade_number, name_ar, curriculum_note, is_active)
           VALUES ($1, $2, $3, $4, TRUE) ON CONFLICT (stage_id, grade_number) DO NOTHING`,
          [stageId, g.num, g.name, g.note],
        );
        const gr = await tx.query<{id: number}>(
          'SELECT id FROM grades WHERE stage_id = $1 AND grade_number = $2',
          [stageId, g.num],
        );
        const gradeId = gr.rows[0].id;

        // Default section 'أ' per grade for the active academic year so staff can immediately assign classes
        await tx.query(
          `INSERT INTO classes (academic_year_id, grade_id, name_ar, capacity)
           VALUES ($1, $2, $3, 40) ON CONFLICT (academic_year_id, grade_id, name_ar) DO NOTHING`,
          [yearId, gradeId, 'شعبة أ'],
        );
      }
    }

    // 4. Configurable Registration Countries & Default Fee Plans (editable by Admin in Settings)
    const countries = [
      {code: 'SD', nameAr: 'السودان', currency: 'SDG', currencyNameAr: 'جنيه سوداني'},
      {code: 'SA', nameAr: 'السعودية', currency: 'SAR', currencyNameAr: 'ريال سعودي'},
      {code: 'EG', nameAr: 'مصر', currency: 'EGP', currencyNameAr: 'جنيه مصري'},
      {code: 'AE', nameAr: 'الإمارات', currency: 'AED', currencyNameAr: 'درهم إماراتي'},
      {code: 'LY', nameAr: 'ليبيا', currency: 'LYD', currencyNameAr: 'دينار ليبي'},
    ];

    for (const c of countries) {
      await tx.query(
        `INSERT INTO countries (code, name_ar, currency_code, currency_name_ar, is_active)
         VALUES ($1, $2, $3, $4, TRUE) ON CONFLICT (code) DO NOTHING`,
        [c.code, c.nameAr, c.currency, c.currencyNameAr],
      );
    }

    const planCount = await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM fee_plans WHERE academic_year_id = $1', [yearId]);
    if (Number(planCount.rows[0].cnt) === 0) {
      // Sudan: 440,000 SDG (4 x 110,000)
      await tx.query(
        `INSERT INTO fee_plans (
          academic_year_id, country_code, currency_code, title,
          total_amount, registration_fee, is_registration_included,
          installments_count, installment_rules_json, effective_from, is_active
        ) VALUES ($1, 'SD', 'SDG', 'خطة السودان القياسية 2026-2027', 440000, 0, TRUE, 4, $2::jsonb, '2026-10-11', TRUE)`,
        [
          yearId,
          JSON.stringify([
            {installmentNumber: 1, title: 'القسط الأول (عند التسجيل)', amount: 110000, dueOffsetDays: 0},
            {installmentNumber: 2, title: 'القسط الثاني (بعد شهر)', amount: 110000, dueOffsetDays: 30},
            {installmentNumber: 3, title: 'القسط الثالث (بعد شهرين)', amount: 110000, dueOffsetDays: 60},
            {installmentNumber: 4, title: 'القسط الرابع (بعد ثلاثة أشهر)', amount: 110000, dueOffsetDays: 90},
          ]),
        ],
      );

      // Saudi Arabia: 1,300 SAR
      await tx.query(
        `INSERT INTO fee_plans (
          academic_year_id, country_code, currency_code, title,
          total_amount, registration_fee, is_registration_included,
          installments_count, installment_rules_json, effective_from, is_active
        ) VALUES ($1, 'SA', 'SAR', 'خطة السعودية القياسية 2026-2027', 1300, 0, TRUE, 4, $2::jsonb, '2026-10-11', TRUE)`,
        [
          yearId,
          JSON.stringify([
            {installmentNumber: 1, title: 'القسط الأول (عند التسجيل)', amount: 325, dueOffsetDays: 0},
            {installmentNumber: 2, title: 'القسط الثاني (بعد شهر)', amount: 325, dueOffsetDays: 30},
            {installmentNumber: 3, title: 'القسط الثالث (بعد شهرين)', amount: 325, dueOffsetDays: 60},
            {installmentNumber: 4, title: 'القسط الرابع (بعد ثلاثة أشهر)', amount: 325, dueOffsetDays: 90},
          ]),
        ],
      );

      // Egypt: 6,000 EGP
      await tx.query(
        `INSERT INTO fee_plans (
          academic_year_id, country_code, currency_code, title,
          total_amount, registration_fee, is_registration_included,
          installments_count, installment_rules_json, effective_from, is_active
        ) VALUES ($1, 'EG', 'EGP', 'خطة مصر القياسية 2026-2027', 6000, 0, TRUE, 4, $2::jsonb, '2026-10-11', TRUE)`,
        [
          yearId,
          JSON.stringify([
            {installmentNumber: 1, title: 'القسط الأول (عند التسجيل)', amount: 1500, dueOffsetDays: 0},
            {installmentNumber: 2, title: 'القسط الثاني (بعد شهر)', amount: 1500, dueOffsetDays: 30},
            {installmentNumber: 3, title: 'القسط الثالث (بعد شهرين)', amount: 1500, dueOffsetDays: 60},
            {installmentNumber: 4, title: 'القسط الرابع (بعد ثلاثة أشهر)', amount: 1500, dueOffsetDays: 90},
          ]),
        ],
      );
    }

    // 5. Default Expense Categories
    for (const cat of ['رواتب ومستحقات', 'منصات وتقنية', 'إدارة وتشغيل', 'مصروفات متنوعة']) {
      await tx.query(
        'INSERT INTO expense_categories (name_ar, is_active) VALUES ($1, TRUE) ON CONFLICT (name_ar) DO NOTHING',
        [cat],
      );
    }
  });
}
