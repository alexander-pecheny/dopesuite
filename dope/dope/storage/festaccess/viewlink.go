package festaccess

import (
	"context"
	"crypto/rand"
	"database/sql"

	"dope/dope/storage/store"
)

// ViewToken is the secret of the fest's link for viewers, "" while it has none.
func ViewToken(ctx context.Context, q store.Queryer, festID int64) (string, error) {
	var token sql.NullString
	err := q.QueryRowContext(ctx, `select view_token from fests where id = ?`, festID).Scan(&token)
	return token.String, err
}

// SetViewLinkTx gives the fest a new link for viewers, which stops the old one
// working, or with on false takes the link away. It answers the new secret.
func SetViewLinkTx(ctx context.Context, tx *sql.Tx, festID int64, on bool) (string, error) {
	token := ""
	if on {
		token = rand.Text()
	}
	_, err := tx.ExecContext(ctx, `update fests set view_token = nullif(?, '') where id = ?`, token, festID)
	return token, err
}
