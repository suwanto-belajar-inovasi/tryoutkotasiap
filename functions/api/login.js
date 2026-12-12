import { createTursoClient, signToken, jsonResponse } from '../_turso.js';

export async function onRequestPost(context) {
  try {
    const { request, env } = context;
    const turso = createTursoClient(env);
    const { username, password, tglLahir } = await request.json();

    const result = await turso.execute({
      sql: "SELECT ID, MadrasahID, Nama, Username, Role, Sekolah, Kelas, TglLahir, Sesi, StatusApproval, KuotaSiswa, NoHP FROM Users WHERE Username = ? AND CAST(Password AS TEXT) = ?",
      args: [String(username || '').trim(), String(password || '').trim()]
    });

    if (result.rows.length > 0) {
      const user = result.rows[0];
      const role = String(user.Role || '').trim().toLowerCase();

      if (role === 'siswa') {
        const dbTgl = String(user.TglLahir || '').trim();
        const inputTgl = String(tglLahir || '').trim();
        if (dbTgl !== inputTgl) {
          return jsonResponse({ status: 'error', msg: 'Tanggal Lahir salah untuk akun Anda!' });
        }
      }

      const madrasahId = user.MadrasahID || user.Sekolah || 'MDR-UNKNOWN';
      const token = await signToken(
        { id: user.ID, role, madrasahId, sekolah: user.Sekolah || '' },
        env.JWT_SECRET || 'rahasia_super_aman_cbt_123'
      );

      return jsonResponse({
        status: 'success',
        data: { ...user, MadrasahID: madrasahId },
        token,
        logo: 'https://lh3.googleusercontent.com/d/1SCvmdQxuqmX_f0gBaYt0Ob53Tws97Hnq'
      });
    }

    return jsonResponse({ status: 'error', msg: 'Username atau Password salah!' });
  } catch (error) {
    return jsonResponse({ status: 'error', msg: error.message }, 500);
  }
}
