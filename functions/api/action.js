import { createTursoClient, verifyToken, sha256Hex, jsonResponse } from '../_turso.js';

let cacheStore = { examPack: {}, examKeys: {}, lastFetchTime: 0 };
const CACHE_TTL = 5 * 60 * 1000;

async function writeAudit(turso, actor, action, targetId, details) {
  try {
    const logId = 'LOG_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
    await turso.execute({
      sql: "INSERT INTO SyncAuditLogs (LogID, ActorID, ActorRole, MadrasahID, Action, TargetID, Details) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [logId, actor.id, actor.role, actor.madrasahId || '', action, targetId || '', JSON.stringify(details || {})]
    });
  } catch (e) {}
}

export async function onRequestPost(context) {
  try {
    const { request, env } = context;
    const turso = createTursoClient(env);
    const { action, args = [] } = await request.json();

    // 1. ENDPOINT PUBLIK (Tanpa Login)
    if (action === 'getLandingData') {
      try {
        const settings = await turso.execute("SELECT * FROM Settings WHERE KeyName IN ('SesiAktif', 'JamSesi1', 'JamSesi2', 'JamSesi3')");
        let data = { SesiAktif: '1', JamSesi1: '07.30 - 09.00', JamSesi2: '09.30 - 11.00', JamSesi3: '11.30 - 13.00' };
        settings.rows.forEach(r => { data[r.KeyName] = r.KeyValue; });
        return jsonResponse({ status: 'success', data });
      } catch (e) {
        return jsonResponse({ status: 'success', data: { SesiAktif: '1', JamSesi1: '07.30 - 09.00', JamSesi2: '09.30 - 11.00', JamSesi3: '11.30 - 13.00' } });
      }
    }

    if (action === 'registerGuru') {
      const d = args[0];
      const id = 'G' + Date.now();
      const madrasahId = 'MDR-' + Date.now().toString().slice(-6);
      const cek = await turso.execute({ sql: "SELECT Username FROM Users WHERE Username = ?", args: [d.username || ''] });
      if (cek.rows.length > 0) return jsonResponse({ status: 'error', msg: 'Username tersebut sudah terpakai!' });
      await turso.batch([
        { sql: "INSERT OR IGNORE INTO Madrasah (MadrasahID, NamaMadrasah) VALUES (?, ?)", args: [madrasahId, d.sekolah || ''] },
        {
          sql: "INSERT INTO Users (ID, MadrasahID, Nama, Username, Password, Role, Sekolah, StatusApproval, KuotaSiswa, NoHP) VALUES (?, ?, ?, ?, ?, 'guru', ?, 'Pending', 0, ?)",
          args: [id, madrasahId, d.nama || '', d.username || '', d.password || '', d.sekolah || '', d.noHP || '']
        }
      ]);
      return jsonResponse({ status: 'success', msg: 'Akun berhasil dibuat. Silakan Login menggunakan Username Anda.' });
    }

    // 2. VERIFIKASI JWT WAJIB UNTUK SEMUA ENDPOINT LAINNYA
    const authHeader = request.headers.get('Authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const session = await verifyToken(bearer, env.JWT_SECRET || 'rahasia_super_aman_cbt_123');
    if (!session) {
      return jsonResponse({ status: 'error', msg: 'Sesi tidak valid atau kedaluwarsa. Silakan login ulang.' }, 401);
    }

    const isSuperAdmin = session.role === 'admin';
    const isAdminMadrasah = session.role === 'guru';
    const isSiswa = session.role === 'siswa';

    // =====================================================================
    // A. ANSWER STAGING GATEWAY (KHUSUS SISWA — PERSISTENT + VERIFIED)
    // =====================================================================
    if (action === 'submitExam' || action === 'stageSubmission') {
      if (!isSiswa) return jsonResponse({ status: 'error', msg: 'Hanya siswa yang dapat mengirim jawaban.' }, 403);

      // Identitas diambil 100% dari JWT & Database (Bukan dari request frontend)
      const [, eid, answers, violations = 0, clientTime = '', attemptId = 'ATT-1'] = args;
      const uid = session.id;
      const madrasahId = session.madrasahId;

      if (!eid || !Array.isArray(answers)) {
        return jsonResponse({ status: 'error', state: 'FAILED', msg: 'Payload jawaban tidak valid.' }, 400);
      }

      const idempotencyKey = `${eid}::${uid}::${attemptId}`;
      const answersJson = JSON.stringify(answers);
      const payloadHash = await sha256Hex(`${uid}|${madrasahId}|${eid}|${attemptId}|${answersJson}`);

      // Cek apakah sudah pernah masuk staging / finalized (Idempotency)
      const existing = await turso.execute({
        sql: "SELECT SubmissionID, Status, PayloadHash FROM AnswerStaging WHERE IdempotencyKey = ?",
        args: [idempotencyKey]
      });

      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        if (row.Status === 'FINALIZED') {
          return jsonResponse({ status: 'success', state: 'FINALIZED', submissionId: row.SubmissionID, msg: 'Jawaban sudah difinalisasi sebelumnya.' });
        }
        return jsonResponse({ status: 'success', state: row.Status, submissionId: row.SubmissionID, msg: 'JAWABAN BERHASIL DISIMPAN (Idempotent)' });
      }

      const submissionId = 'SUB_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
      const queueId = 'QUE_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);

      // Tulis atomik ke AnswerStaging + SubmissionQueue
      await turso.batch([
        {
          sql: "INSERT INTO AnswerStaging (SubmissionID, IdempotencyKey, UserID, MadrasahID, ExamID, AttemptID, AnswersJSON, AnswerCount, PayloadHash, Violations, Status, ClientTime) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?)",
          args: [submissionId, idempotencyKey, uid, madrasahId, eid, attemptId, answersJson, answers.length, payloadHash, Number(violations) || 0, clientTime]
        },
        {
          sql: "INSERT INTO SubmissionQueue (QueueID, SubmissionID, MadrasahID, ExamID, UserID, Status) VALUES (?, ?, ?, ?, ?, 'QUEUED')",
          args: [queueId, submissionId, madrasahId, eid, uid]
        },
        {
          sql: "UPDATE Users SET Status = 'Jawaban Tersimpan (Staging)', Terjawab = ? WHERE ID = ?",
          args: [answers.length, uid]
        }
      ]);

      // VERIFIKASI READ-AFTER-WRITE (Prinsip: NO FALSE SUCCESS NOTIFICATION)
      const verify = await turso.execute({
        sql: "SELECT SubmissionID, PayloadHash, Status FROM AnswerStaging WHERE SubmissionID = ?",
        args: [submissionId]
      });

      if (verify.rows.length === 0 || verify.rows[0].PayloadHash !== payloadHash) {
        return jsonResponse({ status: 'error', state: 'FAILED', msg: 'Verifikasi penyimpanan gagal. Silakan klik kirim ulang.' }, 500);
      }

      await writeAudit(turso, session, 'STAGE_SUBMISSION', submissionId, { examId: eid, answerCount: answers.length });
      return jsonResponse({
        status: 'success',
        state: 'STAGED',
        submissionId,
        payloadHash,
        msg: 'JAWABAN BERHASIL DISIMPAN'
      });
    }

    // =====================================================================
    // B. MONITORING & BATCH SYNC PER MADRASAH (ADMIN MADRASAH / SUPER ADMIN)
    // =====================================================================
    if (action === 'getMadrasahSyncDashboard') {
      if (!isSuperAdmin && !isAdminMadrasah) return jsonResponse({ status: 'error', msg: 'Akses ditolak.' }, 403);
      const targetMadrasah = isSuperAdmin && args[0] ? args[0] : session.madrasahId;

      const totalSiswaRes = await turso.execute({
        sql: "SELECT COUNT(*) as total FROM Users WHERE Role='siswa' AND MadrasahID = ?",
        args: [targetMadrasah]
      });
      const stagingRes = await turso.execute({
        sql: `SELECT s.SubmissionID, s.UserID, u.Nama as NamaSiswa, s.ExamID, s.ClientTime, s.Status as StagingStatus,
                     q.Status as QueueStatus, q.RetryCount, s.ResultRefID, s.FinalizedAt
              FROM AnswerStaging s
              LEFT JOIN Users u ON s.UserID = u.ID
              LEFT JOIN SubmissionQueue q ON s.SubmissionID = q.SubmissionID
              WHERE s.MadrasahID = ? ORDER BY s.ServerReceivedAt DESC LIMIT 500`,
        args: [targetMadrasah]
      });

      const rows = stagingRes.rows;
      const summary = {
        totalPeserta: totalSiswaRes.rows[0]?.total || 0,
        sudahSubmit: rows.length,
        queued: rows.filter(r => r.StagingStatus === 'QUEUED' || r.StagingStatus === 'STAGED').length,
        processing: rows.filter(r => r.StagingStatus === 'PROCESSING').length,
        finalized: rows.filter(r => r.StagingStatus === 'FINALIZED').length,
        failed: rows.filter(r => r.StagingStatus === 'FAILED').length,
        conflict: rows.filter(r => r.StagingStatus === 'CONFLICT').length
      };

      return jsonResponse({ status: 'success', data: { madrasahId: targetMadrasah, summary, rows } });
    }

    if (action === 'runMadrasahBatchSync') {
      if (!isSuperAdmin && !isAdminMadrasah) return jsonResponse({ status: 'error', msg: 'Akses ditolak.' }, 403);
      const targetMadrasah = isSuperAdmin && args[0] ? args[0] : session.madrasahId;
      const batchSize = Math.min(Number(args[1]) || 25, 50); // Batas aman per batch

      const queueItems = await turso.execute({
        sql: `SELECT s.* FROM AnswerStaging s
              WHERE s.MadrasahID = ? AND s.Status IN ('QUEUED', 'STAGED', 'FAILED')
              ORDER BY s.ServerReceivedAt ASC LIMIT ?`,
        args: [targetMadrasah, batchSize]
      });

      if (queueItems.rows.length === 0) {
        return jsonResponse({ status: 'success', msg: 'Tidak ada antrean untuk disinkronkan.', processed: 0 });
      }

      const batchId = 'BAT_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
      await turso.execute({
        sql: "INSERT INTO SyncBatches (BatchID, MadrasahID, TriggeredBy, TotalItems, Status) VALUES (?, ?, ?, ?, 'RUNNING')",
        args: [batchId, targetMadrasah, session.id, queueItems.rows.length]
      });

      let successCount = 0, failedCount = 0, conflictCount = 0;

      for (const item of queueItems.rows) {
        try {
          // 1. Verifikasi Hash Payload (Anti Manipulasi Staging)
          const expectedHash = await sha256Hex(`${item.UserID}|${item.MadrasahID}|${item.ExamID}|${item.AttemptID}|${item.AnswersJSON}`);
          if (expectedHash !== item.PayloadHash) {
            await turso.execute({ sql: "UPDATE AnswerStaging SET Status='CONFLICT', LastError='PayloadHash mismatch' WHERE SubmissionID=?", args: [item.SubmissionID] });
            conflictCount++;
            continue;
          }

          // 2. Cek apakah hasil final sudah ada di Results
          const existingRes = await turso.execute({
            sql: "SELECT ResultID, SubmissionID FROM Results WHERE ExamID=? AND SiswaID=? AND AttemptID=?",
            args: [item.ExamID, item.UserID, item.AttemptID]
          });
          if (existingRes.rows.length > 0) {
            const isSame = existingRes.rows[0].SubmissionID === item.SubmissionID;
            const newStatus = isSame ? 'FINALIZED' : 'CONFLICT';
            await turso.batch([
              { sql: "UPDATE AnswerStaging SET Status=?, ResultRefID=?, FinalizedAt=CURRENT_TIMESTAMP WHERE SubmissionID=?", args: [newStatus, existingRes.rows[0].ResultID, item.SubmissionID] },
              { sql: "UPDATE SubmissionQueue SET Status=?, BatchID=?, UpdatedAt=CURRENT_TIMESTAMP WHERE SubmissionID=?", args: [newStatus, batchId, item.SubmissionID] }
            ]);
            if (isSame) successCount++; else conflictCount++;
            continue;
          }

          // 3. Ambil Kunci Jawaban (dengan cache) & Hitung Skor 100% di Server
          const now = Date.now();
          if (!cacheStore.examKeys[item.ExamID] || (now - cacheStore.lastFetchTime > CACHE_TTL)) {
            const qRes = await turso.execute({ sql: "SELECT QID, Tipe, Key, Skor, Nomor FROM Questions WHERE ExamID=?", args: [item.ExamID] });
            cacheStore.examKeys[item.ExamID] = qRes.rows;
            cacheStore.lastFetchTime = now;
          }
          const qsRows = cacheStore.examKeys[item.ExamID] || [];
          const answers = JSON.parse(item.AnswersJSON || '[]');

          let rawTotalScore = 0, maxPossibleTotalScore = 0, detailLog = [];
          qsRows.forEach(q => { maxPossibleTotalScore += Number(q.Skor) || 0; });

          answers.forEach(ans => {
            const q = qsRows.find(x => x.QID === ans.qid);
            if (!q) return;
            const keys = JSON.parse(q.Key || '[]');
            const maxSkor = Number(q.Skor) || 0;
            let scoreEarned = 0;
            if (q.Tipe === 'PGK' && Array.isArray(ans.answer)) {
              const cSel = ans.answer.filter(v => keys.includes(v)).length;
              const wSel = ans.answer.filter(v => !keys.includes(v)).length;
              if (keys.length > 0) scoreEarned = Math.max(0, (cSel - wSel) / keys.length) * maxSkor;
            } else if (q.Tipe === 'PGKK' && Array.isArray(ans.answer)) {
              let match = 0;
              ans.answer.forEach((v, idx) => { if (v && v === keys[idx]) match++; });
              if (keys.length > 0) scoreEarned = (match / keys.length) * maxSkor;
            } else if (q.Tipe === 'PGS') {
              if (keys.includes(ans.answer)) scoreEarned = maxSkor;
            } else {
              if (Array.isArray(ans.answer) ? JSON.stringify(ans.answer) === JSON.stringify(keys) : keys.includes(ans.answer)) scoreEarned = maxSkor;
            }
            scoreEarned = Math.round(scoreEarned * 100) / 100;
            rawTotalScore += scoreEarned;
            detailLog.push({ i: q.Nomor, s: scoreEarned, m: maxSkor, t: q.Tipe, a: ans.answer });
          });

          const finalScore100 = maxPossibleTotalScore > 0 ? Math.round((rawTotalScore / maxPossibleTotalScore) * 10000) / 100 : 0;
          const resultId = 'RES_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
          const resultHash = await sha256Hex(`${resultId}|${item.UserID}|${item.ExamID}|${finalScore100}`);

          // 4. Commit Atomik ke Results + Update Staging menjadi FINALIZED
          await turso.batch([
            {
              sql: "INSERT INTO Results (ResultID, SubmissionID, SiswaID, MadrasahID, ExamID, AttemptID, TotalNilai, Detail, ResultHash, Pelanggaran, WaktuSubmit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              args: [resultId, item.SubmissionID, item.UserID, item.MadrasahID, item.ExamID, item.AttemptID, finalScore100, JSON.stringify(detailLog), resultHash, item.Violations > 0 ? `Pelanggaran: ${item.Violations}x` : '-', item.ClientTime]
            },
            {
              sql: "UPDATE AnswerStaging SET Status='FINALIZED', ResultRefID=?, FinalizedAt=CURRENT_TIMESTAMP WHERE SubmissionID=?",
              args: [resultId, item.SubmissionID]
            },
            {
              sql: "UPDATE SubmissionQueue SET Status='FINALIZED', BatchID=?, UpdatedAt=CURRENT_TIMESTAMP WHERE SubmissionID=?",
              args: [batchId, item.SubmissionID]
            },
            {
              sql: "UPDATE Users SET Status='Selesai Ujian TKA' WHERE ID=?",
              args: [item.UserID]
            }
          ]);
          successCount++;
        } catch (err) {
          failedCount++;
          await turso.batch([
            { sql: "UPDATE AnswerStaging SET Status='FAILED', LastError=? WHERE SubmissionID=?", args: [err.message, item.SubmissionID] },
            { sql: "UPDATE SubmissionQueue SET Status='FAILED', RetryCount=RetryCount+1, ErrorMessage=?, UpdatedAt=CURRENT_TIMESTAMP WHERE SubmissionID=?", args: [err.message, item.SubmissionID] }
          ]);
        }
      }

      const finalBatchStatus = failedCount === 0 && conflictCount === 0 ? 'COMPLETED' : 'PARTIAL';
      await turso.execute({
        sql: "UPDATE SyncBatches SET SuccessCount=?, FailedCount=?, ConflictCount=?, Status=?, FinishedAt=CURRENT_TIMESTAMP WHERE BatchID=?",
        args: [successCount, failedCount, conflictCount, finalBatchStatus, batchId]
      });
      await writeAudit(turso, session, 'BATCH_SYNC', batchId, { successCount, failedCount, conflictCount });

      return jsonResponse({
        status: 'success',
        msg: `Sinkronisasi selesai: ${successCount} berhasil, ${failedCount} gagal, ${conflictCount} konflik.`,
        data: { batchId, successCount, failedCount, conflictCount }
      });
    }

    // =====================================================================
    // C. REKONSILIASI PUSAT (KHUSUS SUPER_ADMIN)
    // =====================================================================
    if (action === 'getReconciliationReport') {
      if (!isSuperAdmin) return jsonResponse({ status: 'error', msg: 'Hanya Super Admin yang diizinkan.' }, 403);
      const [stg, resTbl] = await Promise.all([
        turso.execute("SELECT Status, COUNT(*) as cnt FROM AnswerStaging GROUP BY Status"),
        turso.execute("SELECT COUNT(*) as totalResults FROM Results")
      ]);
      return jsonResponse({
        status: 'success',
        data: { stagingBreakdown: stg.rows, totalCentralResults: resTbl.rows[0]?.totalResults || 0 }
      });
    }

    // =====================================================================
    // D. ENDPOINT LAMA (DIPERTAHANKAN DENGAN PROTEKSI RBAC SERVER-SIDE)
    // =====================================================================
    if (action === 'getDashboardData') {
      const filterMapel = args[4] || 'ALL';
      const exams = await turso.execute("SELECT ExamID, Judul, Mapel, TargetKelas, Durasi, Token, StartDate, EndDate, Status, AllowDownloadQ FROM Exams WHERE Mapel != 'SURVEY'");
      let output = { logo: 'https://lh3.googleusercontent.com/d/1SCvmdQxuqmX_f0gBaYt0Ob53Tws97Hnq' };

      const settings = await turso.execute("SELECT KeyName, KeyValue FROM Settings WHERE KeyName IN ('SesiAktif', 'JamSesi1', 'JamSesi2', 'JamSesi3')");
      output.sesiAktif = '1'; output.jamSesi1 = '07.30 - 09.00'; output.jamSesi2 = '09.30 - 11.00'; output.jamSesi3 = '11.30 - 13.00';
      settings.rows.forEach(r => {
        if (r.KeyName === 'SesiAktif') output.sesiAktif = r.KeyValue;
        if (r.KeyName === 'JamSesi1') output.jamSesi1 = r.KeyValue;
        if (r.KeyName === 'JamSesi2') output.jamSesi2 = r.KeyValue;
        if (r.KeyName === 'JamSesi3') output.jamSesi3 = r.KeyValue;
      });

      if (isSuperAdmin || isAdminMadrasah) {
        const summaryQuery = isAdminMadrasah
          ? await turso.execute({ sql: "SELECT COALESCE(NULLIF(TRIM(Sekolah), ''), 'Tanpa Sekolah') as Sekolah, COUNT(*) as Jumlah FROM Users WHERE Role = 'siswa' AND MadrasahID = ? GROUP BY TRIM(Sekolah)", args: [session.madrasahId] })
          : await turso.execute("SELECT COALESCE(NULLIF(TRIM(Sekolah), ''), 'Tanpa Sekolah') as Sekolah, COUNT(*) as Jumlah FROM Users WHERE Role = 'siswa' GROUP BY TRIM(Sekolah) ORDER BY Jumlah DESC");

        output.exams = exams.rows;
        output.stats = { totalSiswa: summaryQuery.rows.reduce((a, b) => a + Number(b.Jumlah || 0), 0), totalUjian: exams.rows.length };
        output.schoolSummary = summaryQuery.rows;
        output.schoolRanks = [];
        output.uniqueMapels = [...new Set(exams.rows.map(e => e.Mapel))];
        output.currentMapelFilter = filterMapel;

        if (isAdminMadrasah) {
          const selfData = await turso.execute({ sql: "SELECT StatusApproval, KuotaSiswa FROM Users WHERE ID = ?", args: [session.id] });
          output.statusApproval = selfData.rows[0]?.StatusApproval || 'Pending';
          output.kuotaSiswa = selfData.rows[0]?.KuotaSiswa || 0;
        }
      } else if (isSiswa) {
        const history = await turso.execute({
          sql: "SELECT r.ResultID, r.ExamID, r.WaktuSubmit, r.TotalNilai as Nilai, e.Judul, e.AllowDownloadR, e.AllowDownloadQ, e.ShowStats FROM Results r JOIN Exams e ON r.ExamID = e.ExamID WHERE r.SiswaID = ? AND e.Mapel != 'SURVEY'",
          args: [session.id]
        });
        const staged = await turso.execute({ sql: "SELECT ExamID, Status FROM AnswerStaging WHERE UserID = ?", args: [session.id] });
        const doneSet = new Set([...history.rows.map(h => String(h.ExamID)), ...staged.rows.map(s => String(s.ExamID))]);

        output.history = history.rows;
        output.availableExams = exams.rows.filter(e => e.Status === 'Aktif').map(e => ({ ...e, IsFinished: doneSet.has(String(e.ExamID)) }));
        const userSelf = await turso.execute({ sql: "SELECT Sesi FROM Users WHERE ID = ?", args: [session.id] });
        output.userSesi = userSelf.rows[0]?.Sesi || '1';
      }
      return jsonResponse({ status: 'success', data: output });
    }

    if (action === 'getExamPack') {
      const eid = args[0];
      const cek = await turso.execute({ sql: "SELECT SubmissionID FROM AnswerStaging WHERE ExamID=? AND UserID=?", args: [eid, session.id] });
      if (cek.rows.length > 0) return jsonResponse({ status: 'error', msg: 'Anda sudah mengumpulkan ujian ini.' });

      const now = Date.now();
      if (!cacheStore.examPack[eid] || (now - cacheStore.lastFetchTime > CACHE_TTL)) {
        const examInfo = await turso.execute({ sql: "SELECT * FROM Exams WHERE ExamID=?", args: [eid] });
        const qs = await turso.execute({ sql: "SELECT QID, Tipe, Pertanyaan, Options, Nomor FROM Questions WHERE ExamID=? ORDER BY Nomor ASC", args: [eid] });
        cacheStore.examPack[eid] = { data: qs.rows, duration: examInfo.rows[0].Durasi, judul: examInfo.rows[0].Judul, token: examInfo.rows[0].Token };
        cacheStore.lastFetchTime = now;
      }
      const c = cacheStore.examPack[eid];
      return jsonResponse({ status: 'success', data: c.data, duration: c.duration, judul: c.judul, token: c.token });
    }

    // Proteksi Ketat: Tolak modifikasi nilai/hasil oleh non-SUPER_ADMIN
    if (action === 'adminUpdateResult' || action === 'adminDeleteResult') {
      return jsonResponse({ status: 'error', msg: 'DITOLAK: Hasil final bersifat immutable dan tidak dapat dimodifikasi.' }, 403);
    }

    return jsonResponse({ status: 'success', data: [] });
  } catch (error) {
    return jsonResponse({ status: 'error', msg: error.message }, 500);
  }
}
