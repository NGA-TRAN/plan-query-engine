//! First line: trusted inline fixture JSON. Remaining lines: QueryRequests.
use plan_query_engine::query_sql;
use std::io;

fn main() -> io::Result<()> {
    let mut lines = io::stdin().lines();
    let tables = lines.next().ok_or(io::ErrorKind::UnexpectedEof)??;
    for request in lines {
        println!("{}", query_sql(&request?, &tables));
    }
    Ok(())
}
