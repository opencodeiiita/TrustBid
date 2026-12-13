
import { Link } from "react-router-dom";

export default function NotFoundPage() {
  return (
    <section
      className="panel"
      style={{
        textAlign: "center",
        padding: "70px 20px"
      }}
    >
      <h1 style={{
        fontSize: "100px",
        color: "#60a5fa",
        margin: 0
      }}>
        404
      </h1>

      <h2>Oops! Page Not Found</h2>

      <p style={{ color: "#94a3b8", marginBottom: "30px" }}>
        The page you are looking for does not exist or has been moved.
      </p>

      <Link
        to="/"
        className="btn-primary"
        style={{ textDecoration: "none" }}
      >
        Back to Home
      </Link>
    </section>
  );
}
