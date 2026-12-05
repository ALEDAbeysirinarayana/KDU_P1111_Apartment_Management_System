const { pool, closePool } = require('./config/db');

(async () => {
  try {
    const f = await pool.query('SELECT COUNT(*) AS c FROM facilities');
    const fr = await pool.query('SELECT COUNT(*) AS c FROM facility_reservations');
    const gp = await pool.query(
      "SELECT COUNT(*) AS c FROM parking_management WHERE type = 'guest' AND visitor_name IS NOT NULL"
    );

    console.log('Facilities:              ', f.rows[0].c);
    console.log('Facility Reservations:   ', fr.rows[0].c);
    console.log('Visitor Parking Requests:', gp.rows[0].c);

    const facs = await pool.query('SELECT facility_id, name, status, capacity FROM facilities ORDER BY facility_id');
    console.log('\n-- Apartment Facilities --');
    console.table(facs.rows);

    const frRows = await pool.query(
      'SELECT id, facility_name, status, time_slot FROM facility_reservations ORDER BY id'
    );
    console.log('-- Facility Booking Requests --');
    console.table(frRows.rows);

    const gpRows = await pool.query(
      "SELECT slot_number, visitor_name, guest_date, status FROM parking_management WHERE type = 'guest' AND visitor_name IS NOT NULL ORDER BY id"
    );
    console.log('-- Visitor Parking Requests --');
    console.table(gpRows.rows);
  } catch (err) {
    console.error('Verification failed:', err.message);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
})();
